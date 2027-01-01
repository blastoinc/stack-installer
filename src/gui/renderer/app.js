const screen = document.getElementById('screen')
const stepper = document.getElementById('steps')
const languages = document.getElementById('language')
const theme = document.getElementById('theme')
const state = { choice: {}, tasks: {} }
const THEME_KEY = 'blasto.theme_preference'
const darkQuery = matchMedia('(prefers-color-scheme: dark)')
let info, render

const t = (key, vars = {}) => info.catalogs[info.language][key].replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '')
const normalizeTheme = value => value === 'light' || value === 'dark' ? value : 'system'
const currentTheme = () => normalizeTheme(document.documentElement.getAttribute('data-theme'))

function applyTheme(preference = currentTheme()) {
  preference = normalizeTheme(preference)
  document.documentElement.setAttribute('data-theme', preference)
  if (!info) return
  theme.setAttribute('aria-label', t('app.theme'))
  for (const button of theme.querySelectorAll('[data-theme-value]')) {
    button.textContent = t('theme.' + button.dataset.themeValue)
    button.setAttribute('aria-pressed', String(button.dataset.themeValue === preference))
  }
}

async function setTheme(preference) {
  preference = normalizeTheme(preference)
  try { localStorage.setItem(THEME_KEY, preference) } catch {}
  applyTheme(preference)
  await call('theme', preference)
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false))
  return node
}
const button = (key, onclick, className = '', vars) => el('button', { type: 'button', className, onclick }, t(key, vars))
const actions = (...children) => el('div', { className: 'actions' }, ...children)
const text = (key, vars, className = '') => el('p', { className }, t(key, vars))

async function call(name, ...args) {
  const { ok, value, code, message } = await blasto.call(name, ...args)
  if (!ok) throw Object.assign(new Error(message), { code })
  return value
}

/** Shows a screen. `render` is kept so that a language change redraws the same screen. */
function show(draw, step) {
  render = () => {
    document.documentElement.lang = info.language
    document.getElementById('demo').textContent = t('app.demo')
    languages.setAttribute('aria-label', t('app.language'))
    applyTheme()
    stepper.hidden = step === undefined
    stepper.replaceChildren(...['owner', 'place', 'install'].map((name, index) => {
      const item = el('li', { className: index < step ? 'past' : '' }, t('step.' + name))
      if (index === step) item.setAttribute('aria-current', 'step')
      return item
    }))
    screen.replaceChildren(...[draw()].flat(Infinity).filter(Boolean))
  }
  render()
  screen.focus()
  scrollTo(0, 0)
}
const heading = (key, vars) => el('h1', {}, t(key, vars))

/** Runs a slow step behind a waiting screen and offers a retry when it fails. */
async function attempt(work, { step, back, waiting = 'domain.checking', title }) {
  show(() => [
    heading(waiting),
    el('div', { className: 'card wait', role: 'status' }, el('span', { className: 'spinner', ariaHidden: 'true' }), text('status.working')),
  ], step)
  try { return await work() } catch (error) {
    failure(error, { step, back, title, retry: () => attempt(work, { step, back, waiting, title }) })
  }
}

function failure(error, { step, back, retry, title = 'error.title' }) {
  show(() => [
    heading(title),
    el('div', { className: 'card error', role: 'alert' },
      el('span', { className: 'pill pill-danger' }, t('status.error')),
      el('p', {}, error.message)),
    actions(retry && button('action.retry', retry, 'primary'), back && button('action.back', back),
      error.code === 'dockerMissing' && button('action.getDocker', () => call('open', 'docker')),
      button('action.details', () => call('log'), 'quiet')),
  ], step)
}

function options(name, list, selected) {
  return el('fieldset', { className: 'options' }, list.map(({ value, label, hint, tag }, index) =>
    el('label', { className: 'option' },
      el('input', { type: 'radio', name, value, checked: selected ? value === selected : index === 0 }),
      el('strong', {}, label, tag && el('span', { className: 'tag' }, tag)), hint && el('small', {}, hint))))
}
const picked = name => screen.querySelector(`input[name="${name}"]:checked`).value

function welcome() {
  show(() => [
    heading('welcome.title'), text('welcome.body'), text('welcome.free'), text('welcome.need'),
    actions(button('action.start', () => info.saved ? resume() : owner(), 'primary'),
      info.finished && button('action.showSignIn', async () => finish(await call('result')))),
    info.update && [updateCard(), remoteCard()],
  ])
}

/** What is installed, with the way forward and the way back. */
function updateCard() {
  const { installed, undo, interrupted } = info.update
  return el('div', { className: 'card' + (interrupted ? ' error' : '') },
    interrupted ? text('update.interrupted', { version: undo?.version }) : text('update.installed', { version: installed }),
    actions(!interrupted && button('update.check', checkUpdate, 'primary'),
      undo && button('update.undo', confirmUndo, interrupted ? 'primary' : '', { version: undo.version })))
}

/** Whether Core may start updates here. */
function remoteCard() {
  const on = info.remote
  return el('div', { className: 'card' }, el('h2', {}, t('remote.title')), text(on ? 'remote.on' : 'remote.off'),
    actions(button(on ? 'remote.turnOff' : 'remote.turnOn', () => attempt(async () => {
      await call('remote', !on)
      await refreshed()
      welcome()
    }, { back: welcome, waiting: 'remote.title' }))))
}

const refreshed = async () => { info = { ...await call('info'), language: info.language } }

const checkUpdate = () => attempt(async () => {
  const { offered, newer } = await call('checkUpdate')
  show(() => newer ? [
    heading('update.available', { version: offered }), text('update.body'),
    info.update.target === 'on-premise' && text('update.pause'),
    actions(button('update.install', () => change({ undo: false, title: 'update.progress', done: () => updated(offered) }), 'primary'),
      button('action.back', welcome)),
  ] : [
    heading('update.current'), text('update.installed', { version: info.update.installed }), actions(button('action.back', welcome)),
  ])
}, { back: welcome, waiting: 'update.checking', title: 'update.stopped' })

function confirmUndo() {
  const { version, at } = info.update.undo
  show(() => [
    heading('update.undo', { version }), text('update.undoBody', { version, date: new Date(at).toLocaleString(info.language) }),
    actions(button('update.undo', () => change({ undo: true, title: 'update.undoing', vars: { version }, done: () => undone(version) }),
      'primary', { version }), button('action.back', welcome)),
  ])
}

/** Runs an update or the way back behind the list of its steps. */
async function change({ undo, title, vars, done }) {
  state.tasks = {}
  state.plan = await call('updatePlan', undo)
  state.running = { title, vars, body: 'update.progressBody' }
  progress()
  let problem
  try { await call(undo ? 'undo' : 'update') } catch (error) { problem = error }
  state.running = undefined
  await refreshed()
  problem ? failure(problem, { back: welcome, title: 'update.stopped' }) : done()
}

const updated = version => show(() => [
  heading('update.done', { version }),
  el('div', { className: 'card success', role: 'status' }, el('span', { className: 'pill pill-success' }, t('status.success')),
    info.update.undo ? text('update.doneBody', { previous: info.update.undo.version }) : text('update.doneFinal')),
  actions(button('action.back', welcome)),
])
const undone = version => show(() => [
  heading('update.undone', { version }),
  el('div', { className: 'card success', role: 'status' }, el('span', { className: 'pill pill-success' }, t('status.success'))),
  actions(button('action.back', welcome)),
])

/** Continues an install that already created something, with the choices and the owner that it has. */
const resume = () => attempt(async () => {
  state.owner = info.owner
  state.choice = { ...info.saved }
  if (state.choice.target === 'cloudflare') await call('connectCloudflare')
  if (state.choice.database !== 'own-mysql') return review()
  state.mysql = info.saved.mysql
  await testMysql({})
}, { step: 1, back: welcome })

/** The address that the owner signs in with. */
function owner() {
  show(() => {
    const form = el('form', { noValidate: true },
      el('label', { className: 'field' }, t('owner.label'), el('input', { name: 'owner', type: 'email', placeholder: 'name@example.com',
        autocomplete: 'email', spellcheck: false, value: state.owner ?? '', oninput: event => { state.owner = event.target.value } })),
      actions(el('button', { type: 'submit', className: 'primary' }, t('action.continue')), button('action.back', welcome)))
    form.onsubmit = event => {
      event.preventDefault()
      if (!state.owner?.trim()) return form.querySelector('input').focus()
      attempt(async () => {
        state.owner = (await call('owner', state.owner)).email
        place()
      }, { step: 0, back: owner })
    }
    return [heading('owner.title'), text('owner.body'), form]
  }, 0)
}

function browserScreen({ service, canOpen }) {
  show(() => [
    heading('browser.' + service),
    service === 'planetscale' && text('browser.planetscaleHint'),
    text('browser.wait', {}, 'muted'),
    canOpen && actions(button('action.openAgain', () => call('open', 'browser'))),
  ], state.installing ? 2 : 1)
}

function place() {
  show(() => [
    heading('place.title'), text('place.owner', { email: state.owner }, 'muted'),
    options('target', [
      { value: 'cloudflare', label: t('place.cloudflare'), hint: t('place.cloudflareHint'), tag: t('place.recommended') },
      { value: 'on-premise', label: t('place.on-premise'), hint: t('place.on-premiseHint') },
    ], state.choice.target),
    actions(button('action.continue', () => {
      state.choice = { target: picked('target') }
      return state.choice.target === 'cloudflare' ? cloudflare() : audience()
    }, 'primary'), button('action.back', owner)),
  ], 1)
}

const cloudflare = change => attempt(async () => {
  const { accounts } = await call('connectCloudflare', change)
  state.accounts = accounts
  await domains(accounts[0].id)
}, { step: 1, back: place, waiting: 'browser.cloudflare' })

const domains = accountId => attempt(async () => {
  state.choice.accountId = accountId
  const list = await call('domains', accountId)
  show(() => [
    heading('domain.title'), text('domain.body'),
    state.accounts.length > 1 && el('label', { className: 'field' }, t('domain.account'),
      el('select', { onchange: event => domains(event.target.value) },
        state.accounts.map(({ id, name }) => el('option', { value: id, selected: id === accountId }, name)))),
    list.length ? options('domain', list.map(({ name }) => ({ value: name, label: name })), state.choice.domain)
      : el('div', { className: 'card', role: 'alert' }, text('domain.none')),
    el('label', { className: 'option' },
      el('input', { type: 'checkbox', id: 'connect-core', checked: state.choice.connectCore !== false }),
      el('strong', {}, t('connectCore.label')), el('small', {}, t('connectCore.hint'))),
    actions(list.length ? button('action.continue', () => {
      state.choice.domain = picked('domain')
      state.choice.connectCore = screen.querySelector('#connect-core').checked
      finishPlace()
    }, 'primary') : button('action.retry', () => domains(accountId), 'primary'),
    button('action.back', place), button('action.changeCloudflare', () => cloudflare(true), 'quiet')),
  ], 1)
}, { step: 1, back: place })

function audience() {
  show(() => {
    const field = el('label', { className: 'field', hidden: !state.choice.domain }, t('domain.label'),
      el('input', { id: 'domain', placeholder: 'example.com', autocomplete: 'off', spellcheck: false, value: state.choice.domain ?? '' }))
    const choices = options('audience', [
      { value: 'local', label: t('domain.local'), hint: t('domain.localHint') },
      { value: 'public', label: t('domain.public'), hint: t('domain.publicHint') },
    ], state.choice.domain ? 'public' : 'local')
    choices.onchange = () => {
      field.hidden = picked('audience') === 'local'
      if (!field.hidden) field.querySelector('input').focus()
    }
    const next = () => {
      state.choice.domain = picked('audience') === 'public' ? field.querySelector('input').value : null
      if (state.choice.domain === '') return field.querySelector('input').focus()
      finishPlace()
    }
    field.onkeydown = event => { if (event.key === 'Enter') next() }
    return [heading('domain.localTitle'), choices, field, actions(button('action.continue', next, 'primary'), button('action.back', place))]
  }, 1)
}

const afterPlace = () => state.choice.target === 'cloudflare' ? domains(state.choice.accountId) : audience()

const finishPlace = () => attempt(async () => {
  const defaults = await call('defaults', state.choice.target)
  state.choice.database ??= defaults.database
  state.choice.storage ??= defaults.storage
  if (!state.choice.email) {
    state.choice.email = await call('connectEmail', {
      provider: defaults.email, target: state.choice.target, domain: state.choice.domain,
    })
  }
  state.reviewBack = afterPlace
  await review()
}, { step: 2, back: afterPlace })

function database() {
  const cloud = state.choice.target === 'cloudflare'
  const [mysql, d1, own] = cloud ? ['database.mysql', 'database.d1', 'database.own']
    : ['database.localMysql', 'database.localD1', 'database.localOwn']
  show(() => [
    heading('database.title'),
    options('database', [
      { value: 'mysql', label: t(mysql), hint: t(mysql + 'Hint'), tag: t('place.recommended') },
      { value: 'd1', label: t(d1), hint: t(d1 + 'Hint') },
      { value: 'own-mysql', label: t(own), hint: t(own + 'Hint') },
    ], state.choice.database),
    actions(button('action.continue', () => {
      state.choice.database = picked('database')
      state.reviewBack = database
      return state.choice.database === 'own-mysql' ? mysqlForm() : review()
    }, 'primary'), button('action.back', review)),
  ], 2)
}

function emailChoices() {
  return [
    { value: 'later', label: t('email.later'), hint: t('email.laterHint'), tag: t('place.recommended') },
    { value: 'cloudflare', label: t('email.cloudflare'), hint: t('email.cloudflareHint') },
    { value: 'gmail', label: t('email.gmail'), hint: t('email.gmailHint') },
    { value: 'microsoft', label: t('email.microsoft'), hint: t('email.microsoftHint') },
    { value: 'icloud', label: t('email.icloud'), hint: t('email.icloudHint') },
    { value: 'smtp', label: t('email.smtp'), hint: t('email.smtpHint') },
  ]
}

function email() {
  show(() => [
    heading('email.title'), text('email.body'),
    options('email', emailChoices(), state.emailDraft?.provider ?? state.choice.email?.provider),
      actions(button('action.continue', () => {
      const provider = picked('email')
      state.emailDraft = { provider }
      return provider === 'later' ? saveEmail({ provider: 'later' }) : emailForm()
    }, 'primary'), button('action.back', () => { delete state.emailDraft; review() })),
  ], 2)
}

function emailForm() {
  const provider = (state.emailDraft ?? state.choice.email).provider
  state.emailDetails ??= { from: state.choice.domain ? 'noreply@' + state.choice.domain : state.owner, port: '587', secure: 'false' }
  const names = provider === 'cloudflare' ? ['from']
    : provider === 'gmail' || provider === 'icloud' ? ['user', 'password', 'from']
    : provider === 'smtp' ? ['host', 'port', 'secure', 'user', 'password', 'from']
    : state.emailDetails.microsoft === 'graph' ? ['tenant', 'clientId', 'clientSecret', 'from']
    : ['user', 'password', 'from']
  const field = (name, props) => el('label', { className: 'field' }, t('email.' + name), el('input', {
    name, value: name === 'password' || name === 'clientSecret' || name === 'emailSecret' ? '' : (state.emailDetails[name] ?? ''),
    autocomplete: 'off', spellcheck: false, type: name === 'password' || name === 'clientSecret' || name === 'emailSecret' ? 'password' : 'text',
    oninput: event => { if (!['password', 'clientSecret', 'emailSecret'].includes(name)) state.emailDetails[name] = event.target.value },
    ...props,
  }))
  show(() => {
    const microsoft = provider === 'microsoft' && options('microsoft', [
      { value: 'smtp', label: t('email.microsoftSmtp'), hint: t('email.microsoftSmtpHint') },
      { value: 'graph', label: t('email.microsoftGraph'), hint: t('email.microsoftGraphHint') },
    ], state.emailDetails.microsoft)
    if (microsoft) microsoft.onchange = () => { state.emailDetails.microsoft = picked('microsoft'); emailForm() }
    const form = el('form', { noValidate: true },
      ...names.map(name => field(name, name === 'from' ? { placeholder: 'noreply@example.com' } : {})),
      provider === 'cloudflare' && state.choice.target === 'on-premise' && field('emailSecret'),
      actions(el('button', { type: 'submit', className: 'primary' }, t('action.continue')), button('action.back', email)))
    form.onsubmit = event => {
      event.preventDefault()
      const inputs = [...form.querySelectorAll('input')]
      const empty = inputs.find(({ value }) => !value)
      if (empty) return empty.focus()
      saveEmail({ provider, microsoft: provider === 'microsoft' ? (state.emailDetails.microsoft ?? 'smtp') : undefined,
        ...Object.fromEntries(inputs.map(({ name, value }) => [name, value])) })
    }
    return [heading('email.details'), text('email.' + provider + 'Hint'), microsoft, form]
  }, 2)
}

const saveEmail = details => attempt(async () => {
  state.choice.email = await call('connectEmail', { ...details, target: state.choice.target, domain: state.choice.domain })
  delete state.emailDraft
  state.reviewBack = email
  await review()
}, { step: 2, back: details.provider === 'later' ? email : emailForm, waiting: 'email.saving' })

/** The customer's own MySQL server. After an install has started only its sign-in can change, because the data is there. */
function mysqlForm() {
  state.mysql ??= { port: '3306' }
  const field = (name, props) => el('label', { className: 'field' }, t('mysql.' + name), el('input', {
    name, value: state.mysql[name] ?? '', autocomplete: 'off', spellcheck: false,
    oninput: event => { if (name !== 'password') state.mysql[name] = event.target.value }, ...props,
  }))
  const fixed = { readOnly: Boolean(info.saved) }
  show(() => {
    const form = el('form', { noValidate: true }, field('host', { placeholder: 'db.example.com', ...fixed }),
      field('port', { inputMode: 'numeric', ...fixed }), field('database', fixed), field('user'), field('password', { type: 'password' }),
      actions(el('button', { type: 'submit', className: 'primary' }, t('action.test')), button('action.back', info.saved ? welcome : database)))
    form.onsubmit = event => {
      event.preventDefault()
      const inputs = [...form.querySelectorAll('input')]
      const empty = inputs.find(({ value }) => !value)
      if (empty) return empty.focus()
      testMysql(Object.fromEntries(inputs.map(({ name, value }) => [name, value])))
    }
    return [heading('mysql.title'), text('mysql.body'), text('mysql.' + state.choice.target, {}, 'muted'), form]
  }, 2)
}

const testMysql = details => attempt(async () => {
  state.mysql = await call('connectMysql', { ...details, target: state.choice.target })
  state.reviewBack = mysqlForm
  return review()
}, { step: 2, back: mysqlForm, waiting: 'mysql.testing' })

function storage() {
  const recommended = state.choice.target === 'cloudflare' ? 'r2' : 'local'
  const names = recommended === 'r2' ? ['r2', 'local', 'node', 's3', 'azure_blob', 'gcs'] : ['local', 'node', 'r2', 's3', 'azure_blob', 'gcs']
  show(() => {
    const folder = el('label', { className: 'field', hidden: (state.choice.storage ?? recommended) !== 'local' }, t('storage.folder'),
      el('input', { id: 'storage-dir', placeholder: t('storage.folderDefault'), autocomplete: 'off', spellcheck: false,
        value: state.choice.storageDir ?? '' }))
    const nodes = el('label', { className: 'field', hidden: state.choice.storage !== 'node' }, t('storage.nodes'),
      el('input', { id: 'file-servers', inputMode: 'numeric', value: String(state.choice.fileServers ?? 2) }))
    const choices = options('storage', names.map(value => ({
      value, label: t('storage.' + value), hint: t('storage.' + value + 'Hint'),
      tag: value === recommended ? t('place.recommended') : undefined,
    })), state.choice.storage)
    choices.onchange = () => {
      folder.hidden = picked('storage') !== 'local'
      nodes.hidden = picked('storage') !== 'node'
    }
    return [heading('storage.title'), text('storage.body'), choices, folder, nodes,
      actions(button('action.continue', () => {
        state.choice.storage = picked('storage')
        state.choice.storageDir = state.choice.storage === 'local' ? folder.querySelector('input').value.trim() || undefined : undefined
        state.choice.fileServers = state.choice.storage === 'node' ? Number(nodes.querySelector('input').value) : undefined
        state.reviewBack = storage
        review()
      }, 'primary'), button('action.back', review))]
  }, 2)
}

const review = () => attempt(async () => {
  state.plan = await call('check', state.choice)
  const own = state.choice.database === 'own-mysql' && state.mysql
  show(() => [
    heading('review.title'), info.saved && text('review.resume'), text('review.defaults'),
    el('div', { className: 'card' }, el('dl', {},
      el('dt', {}, t('review.place')), el('dd', {}, t('place.' + state.choice.target)),
      el('dt', {}, t('review.database')), el('dd', { className: 'choice' },
        el('span', {}, own ? t('review.mysql', own) : t(state.plan.database),
          own && el('small', {}, t('mysql.' + own.encryption))),
      ),
      el('dt', {}, t('review.storage')), el('dd', { className: 'choice' },
        el('span', {}, t(state.plan.storage), state.choice.storageDir && el('small', {}, state.choice.storageDir)),
      ),
      el('dt', {}, t('review.email')), el('dd', { className: 'choice' },
        el('span', {}, t('email.' + (state.choice.email?.provider ?? 'later'))),
      ),
      state.choice.target === 'cloudflare' && el('dt', {}, t('review.connectCore')),
      state.choice.target === 'cloudflare' && el('dd', {}, t(state.choice.connectCore === false ? 'review.connectCoreNo' : 'review.connectCoreYes'))),
      !info.saved && el('details', {}, el('summary', {}, t('review.keepOrChange')),
        actions(button('review.changeDatabase', database), button('review.changeStorage', storage), button('review.changeEmail', email)))),
    el('h2', {}, t('review.addresses')),
    el('div', { className: 'card' }, el('ul', { className: 'list' }, state.plan.apps.map(({ name, url }) =>
      el('li', {}, el('span', { className: 'grow' }, name), el('span', { className: 'url' }, url))))),
    actions(button('action.install', install, 'primary'), !info.saved && button('action.back', afterPlace)),
  ], 2)
}, { step: 2, back: info.saved ? welcome : (state.reviewBack ?? afterPlace) })

function progress() {
  const { title, vars, body } = state.running ?? { title: 'progress.title', body: 'progress.body' }
  show(() => [
    heading(title, vars), text(body),
    el('div', { className: 'card' }, el('ul', { className: 'list', ariaLive: 'polite' }, state.plan.steps.map(({ id }) => {
      const status = state.tasks[id] ?? 'queued'
      const pill = status === 'done' ? 'pill-success' : status === 'active' ? 'pill-info' : 'pill-queued'
      return el('li', { className: status }, el('span', { className: 'mark', ariaHidden: 'true' }),
        el('span', { className: 'grow' }, taskName(id)), el('span', { className: 'pill ' + pill }, t('status.' + status)))
    }))),
  ], state.running ? undefined : 2)
}
function taskName(id) {
  const app = state.plan.apps.find(item => item.id === id)
  return app ? t('task.app', { app: app.name }) : t('task.' + id)
}

async function install() {
  state.tasks = {}
  state.installing = true
  progress()
  try { finish(await call('install', state.choice)) } catch (error) {
    // Something may have been created, which fixes the choices for the next try.
    info = { ...await call('info'), language: info.language }
    failure(error, { step: 2, retry: install, back: info.saved ? undefined : review })
  } finally { state.installing = false }
}

function finish(result) {
  const copy = value => {
    const node = button('action.copy', async () => {
      await call('copy', value)
      node.textContent = t('action.copied')
    })
    return node
  }
  show(() => [
    heading('finish.title'),
    el('div', { className: 'card success', role: 'status' }, el('span', { className: 'pill pill-success' }, t('status.success')), text('finish.body')),
    result.cloudflareCore?.status === 'connected' || result.cloudflareCore?.status === 'kept' ? text('finish.cloudflareCore') : '',
    result.cloudflareCore?.status === 'partial' ? el('div', { className: 'card', role: 'status' }, text('finish.cloudflarePartial')) : '',
    result.cloudflareCore?.status === 'failed' ? el('div', { className: 'card', role: 'status' }, text('finish.cloudflareFailed')) : '',
    el('div', { className: 'card' },
      el('ul', { className: 'list' },
        el('li', {}, el('span', { className: 'grow' }, el('small', {}, t('finish.user')), result.email), copy(result.email)),
        el('li', {}, el('span', { className: 'grow' }, el('small', {}, t('finish.password')), result.password), copy(result.password))),
      text('finish.keep', {}, 'muted')),
    el('div', { className: 'card' }, el('ul', { className: 'list' }, result.apps.map(({ id, name, url }) => {
      const open = button('action.open', () => call('open', id))
      open.setAttribute('aria-label', t('action.open') + ' ' + name)
      return el('li', {}, el('span', { className: 'grow' }, name, el('div', { className: 'url' }, url)), open)
    })), result.commandCenterClosed ? text('finish.commandCenter', {}, 'muted') : ''),
    el('h2', {}, t('finish.apps')), text('finish.appsBody'), actions(button('finish.appsLink', () => call('open', 'apps'))),
    el('h2', {}, t('finish.node')), text('finish.nodeBody'),
    actions(button('finish.nodeLink', () => call('open', 'node'), 'primary'), button('action.back', async () => {
      await refreshed()
      welcome()
    })),
    el('details', {}, el('summary', {}, t('finish.nodeCommand')), el('pre', {}, result.command), actions(copy(result.command))),
  ])
}

function ask({ id, name, kind, options: list, price }) {
  const reply = value => {
    call('answer', id, value)
    progress()
  }
  show(() => name === 'confirm' && kind === 'noUndo' ? [
    heading('update.progress'), text('update.noUndo'),
    actions(button('action.agree', () => reply(true), 'primary'), button('action.decline', () => reply(false))),
  ] : name === 'confirm' ? [
    heading('cost.title'), price ? text('cost.price', { price }) : text('cost.unknown'), text('cost.note'),
    actions(button('action.agree', () => reply(true), 'primary'), button('action.decline', () => reply(false))),
  ] : [
    heading('choose.' + kind), options('answer', list), actions(button('action.continue', () => reply(picked('answer')), 'primary')),
  ], 2)
}

blasto.onEvent((name, value) => {
  if (name === 'browser') browserScreen(value)
  if (name === 'question') ask(value)
  if (name === 'step') {
    // Going back after a failed update is a step that no plan starts with.
    if (state.running && !state.plan.steps.some(({ id }) => id === value.id)) {
      state.plan.steps = [...state.plan.steps, value]
      state.tasks = Object.fromEntries(Object.entries(state.tasks).filter(([, status]) => status === 'done'))
    }
    state.tasks[value.id] = value.status
    progress()
  }
})

theme.onclick = event => {
  const button = event.target.closest('[data-theme-value]')
  if (button) setTheme(button.dataset.themeValue)
}
darkQuery.addEventListener('change', () => applyTheme())
languages.onchange = async () => {
  info.language = languages.value
  await call('language', info.language)
  render()
}
blasto.call('info').then(({ value }) => {
  info = value
  languages.value = info.language
  document.getElementById('demo').hidden = !info.demo
  applyTheme(info.themePreference)
  try { localStorage.setItem(THEME_KEY, currentTheme()) } catch {}
  welcome()
})
