const readline = require('node:readline/promises')
const { Writable } = require('node:stream')
const { spawn } = require('node:child_process')
const { parseArgs } = require('node:util')
const { Installer, Stop, cloudSignup, services, targets, databases, storages, emailProviders } = require('../engine')
const { fields, defaults } = require('../engine/email')
const { DemoInstaller } = require('../engine/demo')
const { Agent } = require('../engine/agent')
const { Background } = require('../engine/background')
const { language, translator, explain, taskName, databaseKey, storageKey, nodeCommand, commandCenterClosed } = require('../shared/i18n')

function openPage(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]]
  const child = spawn(command, args, { stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
}

function terminalUi({ t, input, output, open }) {
  const print = (text = '') => output.write(text + '\n')
  let reader
  const ask = async question => {
    if (!input.isTTY) throw new Stop('interactive')
    reader ??= readline.createInterface({ input, output })
    return (await reader.question(question + ' ')).trim()
  }
  /** Asks without showing what is typed. */
  const secret = async question => {
    if (!input.isTTY) throw new Stop('interactive')
    reader?.close()
    reader = undefined
    output.write(question + ' ')
    const silent = readline.createInterface({ input, terminal: true, output: new Writable({ write: (chunk, encoding, done) => done() }) })
    try { return await silent.question('') } finally {
      silent.close()
      print()
    }
  }
  const shown = new Set()
  const ui = {
    print, ask, secret,
    close: () => reader?.close(),
    browser({ service, url, code, opened, demo }) {
      if (!shown.has(service)) {
        shown.add(service)
        print('\n' + t('browser.' + service))
        if (service === 'planetscale') print(t('browser.planetscaleHint'))
        print(t('browser.wait'))
      }
      if (code) print(t('browser.code') + ' ' + code)
      if (url) print(t('cli.openPage') + '\n  ' + url)
      if (url && !opened && !demo) open(url)
    },
    /** Options are { value, label, hint }. The first one is the default. */
    async pick(question, options) {
      print('\n' + question)
      options.forEach(({ label, hint }, index) => print(`  ${index + 1}. ${label}${hint ? '\n     ' + hint : ''}`))
      for (;;) {
        const answer = await ask(`${t('cli.pick')} (${t('cli.default', { number: 1 })}):`) || '1'
        const option = options[Number(answer) - 1]
        if (option) return option.value
      }
    },
    choose: (kind, options) => ui.pick(t('choose.' + kind), options),
    async agree() { return (await ask(t('cli.confirm'))).toLowerCase().startsWith(t('cli.yes')) },
    async confirm(kind, { price }) {
      if (kind === 'noUndo') {
        print('\n' + t('update.noUndo'))
        return ui.agree()
      }
      print('\n' + t('cost.title'))
      print(price ? t('cost.price', { price }) : t('cost.unknown'))
      print(t('cost.note'))
      return ui.agree()
    },
    step(id, status) { print(`${status === 'done' ? '  ✓' : '  …'} ${taskName(t, id)}`) },
  }
  return ui
}

function showResult(ui, t, result) {
  const { urls, email, password } = result
  ui.print('\n' + t('finish.title') + '\n')
  for (const { id, name } of services) ui.print(`  ${name.padEnd(24)}${urls[id]}`)
  ui.print('\n' + t('finish.body'))
  ui.print(`  ${t('finish.user')}: ${email}\n  ${t('finish.password')}: ${password}`)
  ui.print(t('finish.keep'))
  if (result.cloudflareCore?.status === 'connected' || result.cloudflareCore?.status === 'kept') ui.print('\n' + t('finish.cloudflareCore'))
  if (result.cloudflareCore?.status === 'partial') ui.print('\n' + t('finish.cloudflarePartial'))
  if (result.cloudflareCore?.status === 'failed') ui.print('\n' + t('finish.cloudflareFailed'))
  if (commandCenterClosed(result)) ui.print('\n' + t('finish.commandCenter'))
  ui.print('\n' + t('finish.apps') + '\n' + t('finish.appsBody') + '\n  https://blasto.dev/download/')
  ui.print('\n' + t('finish.node') + '\n' + t('finish.nodeBody') + '\n  ' + nodeCommand(urls) + '\n  https://blasto.dev/node/')
}

/**
 * Asks for the customer's own MySQL server until a connection works. Returns the server without its password.
 * A saved server is tested first. Only its sign-in can change, because the data is there.
 */
async function connectMysql({ ui, t, installer, target, saved }) {
  const explained = error => {
    if (!/^(mysql|installDifferent)/.test(error.code)) throw error
    ui.print('\n' + explain(t, error))
  }
  const known = { port: 3306, ...saved }
  if (saved) {
    ui.print('\n' + t('mysql.testing'))
    try { return await installer.connectMysql({ target }) } catch (error) { explained(error) }
  } else ui.print(`\n${t('mysql.title')}\n${t('mysql.body')}\n${t('mysql.' + target)}`)
  for (;;) {
    ui.print()
    for (const name of saved ? ['user'] : ['host', 'port', 'database', 'user']) {
      const preset = known[name] ? ` (${t('cli.default', { number: known[name] })})` : ''
      known[name] = await ui.ask(t('mysql.' + name) + preset + ':') || known[name]
    }
    const password = await ui.secret(t('mysql.password') + ':')
    ui.print(t('mysql.testing'))
    try { return await installer.connectMysql({ ...known, target, password }) } catch (error) { explained(error) }
  }
}

/** Asks only for what is still open. Every wrong answer can be corrected without starting over. */
async function gather({ ui, t, installer, options }) {
  if (installer.saved) {
    ui.print('\n' + t('review.resume'))
    const { mysql: saved, ...choice } = installer.saved
    if (choice.target === 'cloudflare') await installer.connectCloudflare()
    if (choice.database === 'own-mysql') choice.mysql = await connectMysql({ ui, t, installer, target: choice.target, saved })
    return choice
  }
  const target = options.target ?? (options.local ? 'on-premise' : await ui.pick(t('place.title'), [
    { value: 'cloudflare', label: `${t('place.cloudflare')} (${t('place.recommended')})`, hint: t('place.cloudflareHint') },
    { value: 'on-premise', label: t('place.on-premise'), hint: t('place.on-premiseHint') },
    { value: 'cloud', label: t('place.cloud'), hint: t('place.cloudHint') },
  ]))
  if (target === 'cloud') return { target }
  const choice = { target, domain: options.domain ?? null }
  if (target === 'cloudflare') {
    const { accounts } = await installer.connectCloudflare()
    choice.accountId = accounts.length === 1 ? accounts[0].id
      : await ui.choose('account', accounts.map(({ id, name }) => ({ value: id, label: name })))
    if (!choice.domain) {
      const domains = await installer.domains(choice.accountId)
      if (!domains.length) {
        ui.print('\n' + t('domain.none'))
        throw new Stop('cancelled')
      }
      choice.domain = await ui.pick(t('domain.title') + '\n' + t('domain.body'), domains.map(({ name }) => ({ value: name, label: name })))
    }
    choice.connectCore = options.yes ? true
      : ((await ui.ask('\n' + t('connectCore.ask') + ' (' + t('cli.default', { number: t('cli.yes') }) + '):')) || t('cli.yes'))
        .toLowerCase().startsWith(t('cli.yes'))
  } else if (!choice.domain && !options.local) {
    const local = await ui.pick(t('domain.localTitle'), [
      { value: true, label: t('domain.local'), hint: t('domain.localHint') },
      { value: false, label: t('domain.public'), hint: t('domain.publicHint') },
    ])
    if (!local) choice.domain = await ui.ask('\n' + t('domain.label') + ':')
  }
  const defaults = installer.defaults(target)
  choice.database = options.database ?? defaults.database
  if (choice.database === 'own-mysql') choice.mysql = await connectMysql({ ui, t, installer, target })
  choice.storage = options.storage ?? defaults.storage
  if (choice.storage === 'local' && options.storageDir) choice.storageDir = options.storageDir
  if (choice.storage === 'node') choice.fileServers = Number(options.fileServers ?? 2)
  choice.email = options.email
    ? await connectEmail({ ui, t, installer, target, domain: choice.domain, provider: options.email })
    : installer.connectEmail({ provider: defaults.email, target, domain: choice.domain })
  if (!options.yes) await revise({ ui, t, installer, choice, target })
  return choice
}

/** Lets the command line change a default before the review, the same way the window does. */
async function revise({ ui, t, installer, choice, target }) {
  const defaults = installer.defaults(target)
  for (;;) {
    const next = await ui.pick(t('review.keepOrChange'), [
      { value: 'keep', label: t('review.keep') },
      { value: 'database', label: t('review.changeDatabase') },
      { value: 'storage', label: t('review.changeStorage') },
      { value: 'email', label: t('review.changeEmail') },
    ])
    if (next === 'keep') return
    if (next === 'database') {
      choice.database = await ui.pick(t('database.title'), databases.map(value => ({
        value, label: t(databaseKey(target, value)) + (value === defaults.database ? ` (${t('place.recommended')})` : ''),
        hint: t(databaseKey(target, value) + 'Hint'),
      })))
      if (choice.database === 'own-mysql') choice.mysql = await connectMysql({ ui, t, installer, target })
      else delete choice.mysql
    }
    if (next === 'storage') {
      const names = defaults.storage === 'r2' ? ['r2', ...storages.filter(value => value !== 'r2')] : storages
      choice.storage = await ui.pick(t('storage.title'), names.map(value => ({
        value, label: t(storageKey(value)) + (value === defaults.storage ? ` (${t('place.recommended')})` : ''),
        hint: t(storageKey(value) + 'Hint'),
      })))
      delete choice.storageDir
      delete choice.fileServers
      if (choice.storage === 'local') {
        const folder = await ui.ask('\n' + t('storage.folder') + ' (' + t('cli.default', { number: t('storage.folderDefault') }) + '):')
        if (folder) choice.storageDir = folder
      }
      if (choice.storage === 'node') choice.fileServers = 2
    }
    if (next === 'email')
      choice.email = await connectEmail({ ui, t, installer, target, domain: choice.domain })
  }
}

async function connectEmail({ ui, t, installer, target, domain, provider }) {
  const suggested = defaults({ target, domain, ownerEmail: installer.user?.email })
  const chosen = provider ?? await ui.pick(t('email.title') + '\n' + t('email.body'), emailProviders.map(value => ({
    value, label: t('email.' + value) + (value === 'later' ? ` (${t('place.recommended')})` : ''),
    hint: t('email.' + value + 'Hint'),
  })))
  if (chosen === 'later') return installer.connectEmail({ provider: 'later', target, domain })
  const details = { provider: chosen, target, domain, from: suggested.from }
  if (chosen === 'microsoft') details.microsoft = await ui.pick(t('email.microsoftMode'), [
    { value: 'smtp', label: t('email.microsoftSmtp'), hint: t('email.microsoftSmtpHint') },
    { value: 'graph', label: t('email.microsoftGraph'), hint: t('email.microsoftGraphHint') },
  ])
  ui.print('\n' + t('email.details'))
  for (const name of fields(chosen, details.microsoft)) {
    if (name === 'password' || name === 'clientSecret') {
      details[name] = await ui.secret(t('email.' + name) + ':')
      continue
    }
    const preset = name === 'from' ? suggested.from : name === 'port' ? (chosen === 'smtp' ? '587' : '')
      : name === 'secure' ? 'false' : ''
    const shown = preset ? ` (${t('cli.default', { number: preset })})` : ''
    details[name] = await ui.ask(t('email.' + name) + shown + ':') || preset
  }
  if (chosen === 'cloudflare' && target === 'on-premise')
    details.emailSecret = await ui.secret(t('email.emailSecret') + ':')
  try { return installer.connectEmail(details) } catch (error) {
    if (!/^email/.test(error.code)) throw error
    ui.print('\n' + explain(t, error))
    return connectEmail({ ui, t, installer, target, domain, provider: chosen })
  }
}

function declined(ui, t) {
  ui.print(t('cli.stopped'))
  return 1
}

/** Moves an installed stack to the newest release, or only says whether there is one. */
async function update({ ui, t, installer, values }) {
  const { installed, offered, newer } = await installer.checkUpdate()
  ui.print('\n' + t('update.installed', { version: installed }))
  if (!newer) {
    ui.print(t('update.current') + '.')
    return 0
  }
  ui.print(t('update.available', { version: offered }) + '.')
  if (values.check) return 0
  ui.print(t('update.body'))
  if (installer.updateStatus.target === 'on-premise') ui.print(t('update.pause'))
  if (!values.yes && !await ui.agree()) return declined(ui, t)
  ui.print()
  await installer.update()
  const { undo: back } = installer.updateStatus
  ui.print(`\n${t('update.done', { version: offered })}. ${back ? t('update.doneBody', { previous: installed }) + '\n  blasto-stack undo' : t('update.doneFinal')}`)
  return 0
}

async function undo({ ui, t, installer, values, code }) {
  const { interrupted, undo: back } = installer.updateStatus
  if (!back) throw new Stop('undoNothing')
  const { version } = back
  if (interrupted) ui.print('\n' + t('update.interrupted', { version }))
  ui.print('\n' + t('update.undo', { version }) + '. ' + t('update.undoBody', { version, date: new Date(back.at).toLocaleString(code) }))
  if (!values.yes && !await ui.agree()) return declined(ui, t)
  ui.print()
  await installer.undo()
  ui.print('\n' + t('update.undone', { version }) + '.')
  return 0
}

/** Runs the command line and returns the exit code. */
async function main(args, { input = process.stdin, output = process.stdout, env = process.env, open = openPage, create } = {}) {
  let code = language(env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale)
  let t = translator(code)
  let values, positionals
  try {
    ({ values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      target: { type: 'string' }, domain: { type: 'string' }, local: { type: 'boolean' }, database: { type: 'string' },
      storage: { type: 'string' }, 'storage-dir': { type: 'string' }, 'file-servers': { type: 'string' },
      email: { type: 'string' },
      language: { type: 'string' }, yes: { type: 'boolean' }, check: { type: 'boolean' }, demo: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    } }))
    if (values.language && !['en', 'es'].includes(values.language) || positionals.length > (positionals[0] === 'agent' ? 2 : 1) ||
        !['on', 'off', undefined].includes(positionals[1]) ||
        !['install', 'show', 'update', 'undo', 'agent', undefined].includes(positionals[0]) ||
        values.check && positionals[0] !== 'update' ||
        values.target === 'cloud' && ((positionals[0] && positionals[0] !== 'install') ||
          Object.keys(values).some(key => !['target', 'language', 'demo', 'yes', 'help', 'version'].includes(key))) ||
        values.target && values.target !== 'cloud' && !targets.includes(values.target) || values.database && !databases.includes(values.database) ||
        values.storage && !storages.includes(values.storage) ||
        values.email && !emailProviders.includes(values.email) ||
        values.local && (values.domain || values.target === 'cloudflare')) throw Error()
    values.storageDir = values['storage-dir']
    values.fileServers = values['file-servers']
  } catch {
    output.write(t('cli.invalid') + '\n')
    return 2
  }
  if (values.language) t = translator(code = values.language)
  if (values.help) { output.write(t('cli.usage') + '\n'); return 0 }
  if (values.version) { output.write(require('../../package.json').version + '\n'); return 0 }

  function useCloud() {
    const url = cloudSignup(code)
    output.write(t('place.cloudNext') + '\n  ' + url + '\n')
    if (!values.demo) open(url)
    return 0
  }
  if (values.target === 'cloud') return useCloud()
  if (positionals[0] === 'agent' && !positionals[1] && !values.demo) {
    await new Agent().run()
    return 0
  }
  const ui = terminalUi({ t, input, output, open })
  const installer = create ? create(ui) : values.demo ? new DemoInstaller({ ui }) : new Installer({ ui, env })
  installer.language = code
  const stop = () => {
    const { updating } = installer
    installer.cancel()
    // An update first brings the previous version back. The command then ends by itself.
    if (!updating) process.exit(130)
  }
  process.on('SIGINT', stop)
  try {
    if (positionals[0] === 'show') {
      if (!installer.result) { ui.print(t('cli.noResult')); return 1 }
      showResult(ui, t, installer.result)
      return 0
    }
    if (['update', 'undo'].includes(positionals[0])) {
      if (!installer.updateStatus) { ui.print(t('cli.noResult')); return 1 }
      return await (positionals[0] === 'update' ? update : undo)({ ui, t, installer, values, code })
    }
    if (positionals[0] === 'agent') {
      const background = installer.background ?? new Background(installer), on = positionals[1] === 'on'
      await (on ? background.turnOn() : background.turnOff())
      ui.print(t(on ? 'remote.on' : 'remote.off'))
      return 0
    }
    ui.print(t('app.name'))
    if (values.demo) ui.print(t('app.demo'))
    ui.print('\n' + t('welcome.body') + '\n' + t('welcome.noAccount'))
    const { email } = await installer.signIn(language(values.language ?? env.LANG))
    ui.print('\n' + t('place.signedIn', { email }))
    const choice = await gather({ ui, t, installer, options: values })
    if (choice.target === 'cloud') return useCloud()
    const { urls } = await installer.check(choice)
    ui.print('\n' + t('review.title'))
    ui.print(`  ${t('review.place')}: ${t('place.' + choice.target)}`)
    ui.print(`  ${t('review.database')}: ${choice.mysql ? t('review.mysql', choice.mysql) : t(databaseKey(choice.target, choice.database))}`)
    ui.print(`  ${t('review.storage')}: ${t(storageKey(installer.chosenStorage(choice.storage, choice.target)))}`)
    if (choice.storageDir) ui.print(`    ${choice.storageDir}`)
    if (choice.mysql) ui.print(`    ${t('mysql.' + choice.mysql.encryption)}`)
    ui.print(`  ${t('review.email')}: ${t('email.' + (choice.email?.provider ?? 'later'))}`)
    if (choice.target === 'cloudflare')
      ui.print(`  ${t('review.connectCore')}: ${t(choice.connectCore === false ? 'review.connectCoreNo' : 'review.connectCoreYes')}`)
    ui.print(`  ${t('review.addresses')}:`)
    for (const { id } of services) ui.print('    ' + urls[id])
    if (!values.yes && !await ui.agree()) { ui.print(t('cli.stopped')); return 1 }
    ui.print('\n' + t('progress.title') + '. ' + t('progress.body'))
    showResult(ui, t, await installer.install(choice))
    return 0
  } catch (error) {
    if (error.code === 'interactive') { ui.print(t('cli.interactive')); return 2 }
    if (error.name !== 'Stop') installer.log?.(error.stack)
    ui.print('\n' + explain(t, error))
    if (installer.logFile) ui.print(t('cli.log', { file: installer.logFile }))
    return 1
  } finally {
    process.off('SIGINT', stop)
    ui.close()
  }
}

module.exports = { main }
