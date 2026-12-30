const fs = require('node:fs')
const crypto = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const tar = require('tar')
const { sha256 } = require('../src/engine/packages')
const { Installer, services } = require('../src/engine')
const { constants } = require('../src/blasto-runtime')
const { d1Tables, workerName } = require('../src/engine/services')

const ids = services.map(({ id }) => id)
const permissionGroups = [
  { id: 'accounts', name: 'Account Settings Read' }, { id: 'workers', name: 'Workers Scripts Write' },
  { id: 'zones', name: 'Zone Read' }, { id: 'd1', name: 'D1 Write' },
  { id: 'r2', name: 'Workers R2 Storage Write' }, { id: 'hyperdrive', name: 'Hyperdrive Write' },
]
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'blasto-stack-'))
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers })

/** `change` may alter the settings of an app, for example its storage classes. */
async function packages(dir, apps = ids, version = '1.0.0', change = () => ({})) {
  const list = {}
  for (const id of apps) {
    const source = path.join(dir, 'source-' + version, id)
    const variants = {}
    for (const database of ['hyperdrive', 'd1']) {
      fs.mkdirSync(path.join(source, database), { recursive: true })
      fs.writeFileSync(path.join(source, database, 'index.js'), 'export default { fetch: () => new Response("ok") }\n')
      variants[database] = { dir: database, main: 'index.js',
        config: { compatibility_date: '2026-05-01', compatibility_flags: ['nodejs_compat'], vars: { KEPT: 'yes', RELEASE: version }, rules: [],
          ...change(id) } }
    }
    fs.writeFileSync(path.join(source, 'blasto-package.json'),
      JSON.stringify({ schema: 'blasto.stack.package.v1', id, version, variants }))
    const file = path.join(dir, id + '-' + version + '.tgz')
    await tar.c({ gzip: true, file, cwd: source }, fs.readdirSync(source))
    list[id] = { file, sha256: sha256(fs.readFileSync(file)) }
  }
  return list
}

const keys = crypto.generateKeyPairSync('ed25519')
const releaseKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const pinned = (id, version) => `ghcr.io/blastoinc/${id}@sha256:${sha256(id + version)}`

/** A release that is signed like the real one. */
async function release(dir, version, { change, key = keys.privateKey } = {}) {
  const list = await packages(dir, ids, version, change)
  const images = Object.fromEntries(ids.map(id => [id, pinned(id, version)]))
  const statement = JSON.stringify({ schema: 'blasto.stack.release.v1', version, images,
    packages: Object.fromEntries(ids.map(id => [id, list[id].sha256])) })
  return { version, packages: list, images, signed: { statement, signature: crypto.sign(null, Buffer.from(statement), key).toString('base64') } }
}

/** A release from a local file, which needs no signature. */
const localRelease = async dir => ({
  version: '1.0.0', packages: await packages(dir), images: Object.fromEntries(ids.map(id => [id, `ghcr.io/blastoinc/${id}:1.0.0`])),
})

const owner = 'owner@example.com'

/** The setup checklist right after an install. Workers and email are still open, as in the real apps. */
function checklist({ host }) {
  if (/^(blasto-)?pulse\.|:8083$/.test(host)) return { checklist: { owner: true, core: true, vibe: true, email: false } }
  const worker = /^(blasto-)?vibe\./.test(host) ? 'complete' : 'pending'
  return { steps: Object.entries({ owner: 'complete', storage: 'complete', email: 'pending', worker, services: 'complete', mobile: 'optional' })
    .map(([id, status]) => ({ id, status })) }
}

const appOf = ({ hostname, port }) => services.find(service => hostname === 'localhost' ? port === String(service.port)
  : hostname.split('.')[0].replace(/^blasto-/, '') === service.host)?.id
const redirect = (location, cookie) =>
  new Response(null, { status: 302, headers: { location: String(location), ...(cookie && { 'set-cookie': cookie + '; Path=/; Secure' }) } })

/**
 * Fake Core and the sign-in of the other apps, with the rules of the real ones that matter here. `settings` returns the
 * settings that the installer gave an app, and `builtin` are the clients that Core has by itself. Returns nothing for requests that have to do with something else.
 */
function sharedSignIn(settings, builtin) {
  const core = { owner: null, clients: new Map(builtin.map(client => [client.client_id, client])),
    profile: { id: 'owner', email: null, display_name: null, apps: { core: { role: 'owner' }, vibe: { role: 'admin' } } },
    codes: new Map(), logouts: 0, connectors: [], lastConnector: null }
  const coreCookie = 'blasto_core=core-session', appCookie = 'blasto_session=abc'
  const known = ({ username, email, password }) => core.owner && [username, email].includes(core.owner.email) && password === core.owner.password

  function answerCore({ url, method, body, headers }) {
    const env = settings('core'), signedIn = headers?.Cookie === coreCookie
    if (url.pathname === '/.well-known/openid-configuration')
      return json({ issuer: env.BLASTO_PUBLIC_URL, authorization_endpoint: env.BLASTO_PUBLIC_URL + '/authorize' })
    if (url.pathname === '/auth/setup') {
      if (core.owner) return json({}, 409)
      if (body.setup_token !== env.CORE_API_TOKEN) return json({}, 403)
      core.owner = { email: body.email, password: body.password }
      return json({})
    }
    if (url.pathname === '/auth/login') return known(body) ? json({}, 200, { 'set-cookie': coreCookie + '; Path=/; Secure' }) : json({}, 401)
    if (url.pathname === '/auth/logout') return core.logouts++, json({})
    if (url.pathname === '/api/auth/token') return signedIn ? json({ token: 'core-user-token' }) : json({}, 401)
    if (/^\/api\/(admin\/sso\/clients|users\/owner)$/.test(url.pathname)) {
      if (headers?.Authorization !== 'Bearer ' + env.CORE_API_TOKEN) return json({}, 401)
      if (url.pathname.endsWith('owner')) {
        if (method === 'PATCH') Object.assign(core.profile, body)
        return json(core.profile)
      }
      if (method === 'POST' && body.public && 'client_secret' in body) return json({}, 400)
      if (method === 'POST') core.clients.set(body.client_id, { ...core.clients.get(body.client_id), ...body })
      return json({ clients: [...core.clients.values()].map(({ client_secret, ...client }) => ({ ...client, has_secret: Boolean(client_secret) })) })
    }
    if (url.pathname === '/api/connectors/accounts') {
      if (headers?.Authorization !== 'Bearer ' + env.CORE_API_TOKEN) return json({}, 401)
      if (!env.BLASTO_CONNECTOR_KEY) return json({ error: 'hub' }, 400)
      if (method === 'GET') return json({ accounts: core.connectors.map(({ credentials, ...account }) => account) })
      if (method === 'POST') {
        const account = { id: 'cf-' + (core.connectors.length + 1), provider: body.provider, status: 'connected',
          scopes: body.scopes ?? [], provider_account_id: body.account_id, auth_mode: body.auth_mode, credentials: body.credentials }
        core.connectors.push(account)
        core.lastConnector = body
        const { credentials, ...shown } = account
        return json({ account: shown })
      }
    }
    if (url.pathname.startsWith('/api/connectors/accounts/') && method === 'PATCH') {
      if (headers?.Authorization !== 'Bearer ' + env.CORE_API_TOKEN) return json({}, 401)
      if (!env.BLASTO_CONNECTOR_KEY) return json({ error: 'hub' }, 400)
      const id = url.pathname.split('/').at(-1)
      const account = core.connectors.find(item => item.id === id)
      if (!account) return json({}, 404)
      Object.assign(account, { scopes: body.scopes ?? account.scopes, auth_mode: body.auth_mode ?? account.auth_mode,
        credentials: body.credentials ?? account.credentials, provider_account_id: body.account_id ?? account.provider_account_id })
      core.lastConnector = body
      const { credentials, ...shown } = account
      return json({ account: shown })
    }
    if (url.pathname.startsWith('/api/connectors/accounts/') && method === 'DELETE') {
      if (headers?.Authorization !== 'Bearer ' + env.CORE_API_TOKEN) return json({}, 401)
      const id = url.pathname.split('/').at(-1)
      core.connectors = core.connectors.filter(account => account.id !== id)
      return json({ ok: true })
    }
    if (url.pathname === '/authorize') {
      const { client_id, redirect_uri, state } = Object.fromEntries(url.searchParams)
      if (!core.clients.get(client_id)?.redirect_uris.includes(redirect_uri)) return json({}, 400)
      if (!signedIn) return new Response('Sign in')
      const code = 'code-' + core.codes.size
      core.codes.set(code, client_id)
      return redirect(`${redirect_uri}?code=${code}&state=${state}`)
    }
    if (url.pathname === '/api/setup/walkthrough' && !signedIn) return json({}, 401)
  }

  function answerApp(id, { url, body, headers }) {
    const env = settings(id), signedIn = headers?.Cookie === appCookie
    if (id === 'vibe' && url.pathname === '/api/setup/heartbeat') {
      const token = body.service === 'core' && env.CORE_API_TOKEN || env['VIBE_' + body.service.toUpperCase() + '_TOKEN']
      return json({}, token && headers.Authorization === 'Bearer ' + token ? 200 : 403)
    }
    if (/\/login$/.test(url.pathname) && !url.pathname.includes('/sso/'))
      return known(body) ? json({}, 200, { 'set-cookie': appCookie + '; Path=/; Secure' }) : json({}, 401)
    if (url.pathname === '/api/auth/session')
      return json({ authenticated: signedIn, sso_enabled: Boolean(env.CORE_SSO_URL), sso_login_url: '/api/auth/sso/login' })
    if (url.pathname === '/api/auth/sso/login') {
      const query = new URLSearchParams({ response_type: 'code', client_id: env.CORE_SSO_CLIENT_ID, state: 'state-1',
        redirect_uri: url.origin + '/api/auth/sso/callback', code_challenge: 'challenge', code_challenge_method: 'S256' })
      return redirect(`${env.CORE_SSO_URL}/authorize?${query}`, 'sso_state=state-1')
    }
    if (url.pathname === '/api/auth/sso/callback') {
      const code = url.searchParams.get('code'), client = core.clients.get(core.codes.get(code))
      core.codes.set(code, null)
      const accepted = headers?.Cookie === 'sso_state=state-1' && client?.client_id === id && client.client_secret === env.CORE_SSO_CLIENT_SECRET
      return accepted ? redirect('/', appCookie) : json({}, 400)
    }
    if (['/api/setup/walkthrough', '/api/settings', '/api/home'].includes(url.pathname) && !signedIn) return json({}, 401)
  }
  return { core, answer: (id, request) => id === 'core' ? answerCore(request) : answerApp(id, request) }
}

/**
 * Fake Cloudflare, PlanetScale, MySQL, Docker and apps. Records every request and command.
 * `mysql` receives the connection options and may return the error that the server answers with.
 * `tables` changes the tables of a D1 database, and `answer` may replace the response of an app.
 * `routes` are the Worker routes of the domain, and `core` in the result is the state of the fake Core.
 * `builtin` are the clients that a newer Core has before the installer registers any.
 * The release comes from a local file. `github.release` is the one that GitHub offers, for installers without that file.
 */
async function world({ conflicts = false, scripts = [], accept = true, domains = ['example.com'],
  mysql = () => undefined, hyperdriveError, coreDomain, tables = (id, names) => names, answer = () => undefined, routes = [],
  builtin = [], refuseCloudflare = [], refuseConnectors = false, coreSecrets, wranglerAuth, refuseTokenMint = false, refuseCfMint = false } = {}) {
  const dir = tempDir()
  const releaseFile = path.join(dir, 'release.json')
  fs.writeFileSync(releaseFile, JSON.stringify(await localRelease(dir)))
  const github = { release: undefined }
  const uploads = {}, requests = [], commands = [], steps = [], questions = [], deployed = []
  // Wrangler keeps a secret that is not sent again.
  const uploadedSecrets = {}
  const settings = id => {
    const upload = uploads[workerName(id)]
    if (upload) return { ...upload.config.vars, ...uploadedSecrets[workerName(id)] }
    const compose = fs.readFileSync(path.join(dir, 'state', 'server', 'compose.json'), 'utf8')
    return JSON.parse(compose.replaceAll('$$', '$')).services[id].environment
  }
  const shared = sharedSignIn(settings, builtin)
  // Every upload makes a version, and a deployment picks the one that answers.
  const live = {}, versions = {}

  async function fetch(input, options = {}) {
    const url = new URL(input)
    const method = options.method ?? 'GET'
    const body = options.body && JSON.parse(options.body)
    requests.push({ url: url.href, method, body, headers: options.headers })
    if (url.hostname === 'github.com') {
      const { release: offered } = github
      if (url.href === constants().manifestUrl) return offered ? json(offered) : json({}, 404)
      const [, version, id] = url.pathname.match(/\/stack-v([\d.]+)\/blasto-([\w-]+)-\1\.tgz$/) ?? []
      return offered?.version === version && offered.packages[id] ? new Response(fs.readFileSync(offered.packages[id].file)) : json({}, 404)
    }
    if (url.hostname === 'api.cloudflare.com') {
      const route = url.pathname.replace('/client/v4', '')
      const reply = result => json({ success: true, result, result_info: { total_pages: 1 } })
      if (refuseCloudflare.some(part => route.includes(part)))
        return json({ success: false, errors: [{ code: 10000, message: 'Refused' }] }, 403)
      if (route === '/zones') return reply(domains.map(name => ({ id: 'zone-' + name, name, name_servers: [] })))
      if (route.endsWith('/workers/routes')) return reply(routes)
      const list = route.includes('/workers/routes/') ? routes : route.includes('/workers/scripts/') ? deployed : undefined
      if (method === 'DELETE' && list) {
        const name = route.split('/').at(-1)
        return reply(list.splice(list.findIndex(item => (item.id ?? item) === name), 1))
      }
      if (route.endsWith('/workers/scripts')) return reply([...scripts, ...deployed].map(id => ({ id })))
      if (route.endsWith('/settings')) return reply({ bindings: Object.entries(uploads[route.split('/').at(-2)]?.config.vars ?? {})
        .map(([name, text]) => ({ type: 'plain_text', name, text })) })
      if (route.endsWith('/deployments')) {
        const name = route.split('/').at(-2)
        if (method === 'POST') live[name] = body.versions[0].version_id
        return reply({ deployments: live[name] ? [{ versions: [{ version_id: live[name], percentage: 100 }] }] : [] })
      }
      if (route.includes('/workers/services/')) {
        const { migrations = [] } = uploads[route.split('/').at(-1)]?.config ?? {}
        return reply({ default_environment: { script: { migration_tag: migrations.at(-1)?.tag } } })
      }
      if (route.endsWith('/time_travel/bookmark')) return reply({ bookmark: 'bookmark-' + route.split('/').at(-3) })
      if (route.endsWith('/blasto-core/secrets')) return reply((coreSecrets ?? Object.keys(uploadedSecrets['blasto-core'] ?? {})).map(name => ({ name, type: 'secret_text' })))
      if (route === '/user/tokens/permission_groups') return reply(permissionGroups)
      if (route === '/user/tokens' && method === 'POST')
        return refuseTokenMint ? json({ success: false, errors: [{ code: 10000, message: 'Refused' }] }, 403)
          : reply({ value: 'core-cloudflare-token' })
      if (route.endsWith('/d1/database')) return reply(method === 'GET' ? [] : { uuid: 'd1-' + body.name })
      if (route.endsWith('/query')) {
        const id = route.split('/').at(-2).replace('d1-blasto-', '')
        const names = d1Tables[id].map(name => name.startsWith('_') ? 'app' + name : name)
        return reply([{ results: body.sql.startsWith('SELECT') ? tables(id, names).map(name => ({ name })) : [] }])
      }
      if (route.endsWith('/hyperdrive/configs') && hyperdriveError)
        return json({ success: false, errors: [{ code: hyperdriveError, message: 'Refused' }] }, 400)
      if (route.endsWith('/hyperdrive/configs')) return reply({ id: 'hyperdrive-id' })
      // `coreDomain` is the Worker that has the address of Core. It changes when the address moves.
      const target = coreDomain && route.match(/scripts\/([\w-]+)\/domains\/(changeset|records)$/)
      if (target?.[2] === 'changeset' && ['blasto-core', 'blasto-front'].includes(target[1]) && target[1] !== coreDomain.service)
        return reply({ updated: [{ modified: true, id: 'original' }] })
      if (target?.[2] === 'records' && body.origins[0].hostname === coreDomain.hostname) coreDomain.service = target[1]
      if (route.endsWith('/workers/domains/records/original')) return reply(coreDomain)
      if (route.endsWith('/changeset')) return reply({ added: [], updated: [], conflicting: conflicts ? [{}] : [] })
      return reply({})
    }
    if (url.pathname === '/cdn-cgi/trace') return new Response('fl=1\nip=203.0.113.9\n')
    const replaced = answer({ url, method, body, headers: options.headers, live, versions, app: appOf(url) })
    if (replaced) return replaced
    // On-premise the gateway protects Vibe, with or without a domain. On Cloudflare Vibe is a Worker with its own sign-in.
    const id = appOf(url)
    if (id === 'vibe' && !deployed.includes('blasto-vibe')) return json({}, options.headers?.Authorization ? 200 : 401)
    if (refuseConnectors && url.pathname === '/api/connectors/accounts') return json({ error: 'hub' }, 400)
    const answered = id && shared.answer(id, { url, method, body, headers: options.headers })
    if (answered) return answered
    if (url.pathname === '/api/setup/walkthrough') return json(checklist(url))
    return json({})
  }

  async function run(command, args, options = {}) {
    const name = path.basename(command)
    const entry = { name, args, input: options.input }
    commands.push(entry)
    const ok = stdout => ({ code: 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout ?? {}), stderr: '' })
    const line = args.join(' ')
    if (name === 'wrangler') {
      if (args[0] === 'whoami') return ok({ loggedIn: true, email: 'owner@example.com', accounts: [{ id: 'account-1', name: 'Example' }] })
      if (args[0] === 'auth') return ok(wranglerAuth ?? { type: 'oauth', token: 'cloudflare-token' })
      if (line.includes('signature')) return ok({ account_id: 'account-1', timestamp: '1', signature: 'signed-proof' })
      if (args[0] === 'deploy') {
        entry.config = JSON.parse(fs.readFileSync(args[2], 'utf8'))
        entry.secrets = JSON.parse(fs.readFileSync(args[4], 'utf8'))
        deployed.push(entry.config.name)
        uploads[entry.config.name] = entry
        uploadedSecrets[entry.config.name] = { ...uploadedSecrets[entry.config.name], ...entry.secrets }
        const versionId = `${entry.config.name}#${(versions[entry.config.name]?.length ?? 0) + 1}`
        versions[entry.config.name] = [...versions[entry.config.name] ?? [], versionId]
        live[entry.config.name] = versionId
      }
    }
    if (name === 'pscale') {
      if (line.startsWith('org list')) return ok([{ name: 'example' }])
      if (line.startsWith('size')) return ok([{ name: 'PS_10', rate: 39 }])
      if (line.startsWith('database show')) return { code: 1, stdout: '', stderr: '' }
      if (line.startsWith('branch show')) return ok({ ready: true })
      if (line.startsWith('password create')) return ok({ access_host_url: 'db.example.net', username: 'dbuser', plain_text: 'database-password' })
    }
    if (name === 'docker' && args[0] === 'run') return ok('$2a$14$abcdefghijklmnopqrstuuJ\n')
    if (name === 'cf') {
      if (args[1] === 'whoami') return ok('{"authenticated": true}')
      if (args[0] === 'accounts') return ok([{ id: 'account-1', name: 'Example' }])
      if (args[0] === 'd1') return ok({ uuid: 'core-d1' })
      if (args[2] === 'permission-groups') return ok([{ id: 'other', name: 'D1 Read' }, { id: 'write', name: 'D1 Write' }, ...permissionGroups])
      if (args[2] === 'create') {
        if (refuseCfMint && args.includes('Blasto Core')) return { code: 1, stdout: '', stderr: 'Refused' }
        return ok({ value: args.includes('Blasto Core') ? 'core-cloudflare-token' : 'd1-only-token' })
      }
    }
    return ok()
  }

  const queries = []
  const nowhere = { resolve4: () => Promise.reject(Error()), resolve6: () => Promise.reject(Error()), resolveCname: () => Promise.reject(Error()) }
  const options = (extra = {}) => ({
    dir: path.join(dir, 'state'), env: { BLASTO_STACK_RELEASE: releaseFile }, fetch, run, sleep: async () => {},
    resolverFor: async () => nowhere, busy: async () => false,
    releaseKey,
    resolver: { resolve4: async () => ['203.0.113.9'], resolve6: () => Promise.reject(Error()) },
    connect: async options => {
      const problem = mysql(options)
      if (problem) throw Object.assign(Error(problem.code), problem)
      return { query: async sql => { queries.push([options, sql]); return [[{ version: '8.4.0' }]] }, end: async () => {} }
    },
    lookup: async host => [{ address: host.endsWith('.internal') ? '10.0.0.5' : '203.0.113.20' }],
    ui: {
      browser() {}, step: (id, status) => steps.push(id + ':' + status),
      async choose(kind) { throw Error('Unexpected question: ' + kind) },
      async confirm(kind, details) { questions.push([kind, details]); return accept },
    },
    ...extra,
  })
  const create = extra => {
    const installer = new Installer(options(extra))
    installer.planetscale.tool = async () => 'pscale'
    return installer
  }
  /** Turns a finished install into one from before Blasto was free, with a license, Blasto Admin and the table of the website. */
  function licensed(installer, { tenant, noted = tenant } = {}) {
    const { store } = installer, { state } = store, cloud = state.install.target === 'cloudflare'
    const { tenant: later, ...rest } = state
    const url = cloud ? 'https://admin.example.com' : 'http://localhost:8081'
    fs.writeFileSync(store.stateFile, JSON.stringify({ ...rest,
      license: { public_key: 'public-key-value', server: 'https://admin.blasto.dev', ...(noted && { tenant_id: noted }) },
      result: { ...state.result, urls: { ...state.result.urls, admin: url } }, opened: { ...state.opened, admin: true },
      ...(cloud && { hosts: { ...state.hosts, admin: 'admin.example.com' }, deployed: { ...state.deployed, 'blasto-admin': true } }),
      ...(state.d1 && { d1: { ...state.d1, 'blasto-admin': 'd1-blasto-admin', 'blasto-website': 'd1-blasto-website' } }) }))
    fs.writeFileSync(store.secretsFile, JSON.stringify({ ...store.secrets, licenseKey: 'license-key-value', inviteService: 'invite-service-value',
      coreInvite: 'core-invite-value', 'sso-admin': 'sso-admin-value' }))
    const old = { LICENSE_ED25519_PUBLIC_KEY: 'public-key-value', ADMIN_PUBLIC_URL: url, ...(tenant && { LICENSE_TENANT_ID: tenant }) }
    if (cloud) {
      deployed.push('blasto-admin')
      versions['blasto-admin'] = [live['blasto-admin'] = 'blasto-admin#1']
      for (const name of Object.keys(uploads)) Object.assign(uploads[name].config.vars ??= {}, old)
      return
    }
    const file = store.path('server', 'compose.json'), compose = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const id of ids) Object.assign(compose.services[id].environment, old, { BLASTO_LICENSE_KEY: 'license-key-value' })
    compose.services.admin = { image: 'ghcr.io/blastoinc/admin:1.0.0', environment: old, volumes: ['admin-data:/data'] }
    compose.volumes['admin-data'] = {}
    fs.writeFileSync(file, JSON.stringify(compose))
  }

  return { dir, create, options, requests, commands, steps, questions, queries, releaseFile, github, licensed, routes, deployed, live, versions, core: shared.core }
}

module.exports = { world, owner, localRelease, release, releaseKey, packages, checklist, json, tempDir, ids }
