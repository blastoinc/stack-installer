const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const tar = require('tar')
const { sha256 } = require('../src/engine/packages')
const { Installer, services } = require('../src/engine')
const { d1Tables } = require('../src/engine/services')

const ids = [...services.map(({ id }) => id), 'core-safety']
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'blasto-stack-'))
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers })

async function packages(dir, apps = ids) {
  const list = {}
  for (const id of apps) {
    const source = path.join(dir, 'source', id)
    const variants = {}
    for (const database of ['hyperdrive', 'd1']) {
      fs.mkdirSync(path.join(source, database), { recursive: true })
      fs.writeFileSync(path.join(source, database, 'index.js'), 'export default { fetch: () => new Response("ok") }\n')
      variants[database] = { dir: database, main: 'index.js',
        config: { compatibility_date: '2026-05-01', compatibility_flags: ['nodejs_compat'], vars: { KEPT: 'yes' }, rules: [] } }
    }
    fs.writeFileSync(path.join(source, 'blasto-package.json'),
      JSON.stringify({ schema: 'blasto.stack.package.v1', id, version: '1.0.0', variants }))
    const file = path.join(dir, id + '.tgz')
    await tar.c({ gzip: true, file, cwd: source }, fs.readdirSync(source))
    list[id] = { file, sha256: sha256(fs.readFileSync(file)) }
  }
  return list
}

async function grant(dir) {
  return {
    account: { email: 'owner@example.com' },
    license: { key: 'license-key-value', public_key: 'public-key-value', tenant_id: 'tenant-1', server: 'https://admin.blasto.dev' },
    release: {
      version: '1.0.0', packages: await packages(dir),
      images: Object.fromEntries(ids.map(id => [id, `registry.blasto.dev/${id}:1.0.0`])),
      registry: { host: 'registry.blasto.dev', username: 'install', password: 'registry-password' },
    },
  }
}

/** The setup checklist right after an install. Workers and email are still open, as in the real apps. */
function checklist({ host }) {
  if (/^(blasto-)?pulse\.|:8083$/.test(host)) return { checklist: { owner: true, core: true, vibe: true, email: false } }
  const worker = /^(blasto-)?vibe\./.test(host) ? 'complete' : 'pending'
  return { steps: Object.entries({ owner: 'complete', storage: 'complete', email: 'pending', worker, services: 'complete', mobile: 'optional' })
    .map(([id, status]) => ({ id, status })) }
}

/**
 * Fake Cloudflare, PlanetScale, MySQL, Docker and apps. Records every request and command.
 * `mysql` receives the connection options and may return the error that the server answers with.
 * `tables` changes the tables of a D1 database, and `answer` may replace the response of an app.
 */
async function world({ conflicts = false, scripts = [], accept = true, domains = ['example.com'],
  mysql = () => undefined, hyperdriveError, coreDomain, tables = (id, names) => names, answer = () => undefined } = {}) {
  const dir = tempDir()
  const grantFile = path.join(dir, 'grant.json')
  fs.writeFileSync(grantFile, JSON.stringify(await grant(dir)))
  const requests = [], commands = [], steps = [], questions = [], deployed = []
  const owners = new Set()

  async function fetch(input, options = {}) {
    const url = new URL(input)
    const method = options.method ?? 'GET'
    const body = options.body && JSON.parse(options.body)
    requests.push({ url: url.href, method, body, headers: options.headers })
    if (url.hostname === 'api.cloudflare.com') {
      const route = url.pathname.replace('/client/v4', '')
      const reply = result => json({ success: true, result, result_info: { total_pages: 1 } })
      if (route === '/zones') return reply(domains.map(name => ({ id: 'zone-' + name, name, name_servers: [] })))
      if (route.endsWith('/workers/scripts')) return reply([...scripts, ...deployed].map(id => ({ id })))
      if (route.endsWith('/d1/database')) return reply({ uuid: 'd1-' + body.name })
      if (route.endsWith('/query')) {
        const id = route.split('/').at(-2).replace('d1-blasto-', '')
        const names = d1Tables[id].map(name => name.startsWith('_') ? 'app' + name : name)
        return reply([{ results: body.sql.startsWith('SELECT') ? tables(id, names).map(name => ({ name })) : [] }])
      }
      if (route.endsWith('/hyperdrive/configs') && hyperdriveError)
        return json({ success: false, errors: [{ code: hyperdriveError, message: 'Refused' }] }, 400)
      if (route.endsWith('/hyperdrive/configs')) return reply({ id: 'hyperdrive-id' })
      if (coreDomain && route.endsWith('/blasto-core-safety/domains/changeset'))
        return reply({ updated: [{ modified: true, id: 'original' }] })
      if (route.endsWith('/workers/domains/records/original')) return reply(coreDomain)
      if (route.endsWith('/changeset')) return reply({ added: [], updated: [], conflicting: conflicts ? [{}] : [] })
      return reply({})
    }
    if (url.pathname === '/cdn-cgi/trace') return new Response('fl=1\nip=203.0.113.9\n')
    const replaced = answer({ url, method, body, headers: options.headers })
    if (replaced) return replaced
    if (/\/login$/.test(url.pathname)) return json({}, 200, { 'set-cookie': 'blasto_session=abc; Path=/; Secure' })
    const signedIn = options.headers?.Cookie === 'blasto_session=abc'
    if (['/api/setup/walkthrough', '/api/settings', '/api/auth/token', '/api/home'].includes(url.pathname) && !signedIn) return json({}, 401)
    if (url.pathname === '/api/auth/session') return json({ authenticated: signedIn })
    if (url.pathname === '/api/auth/token') return json({ token: 'core-user-token' })
    if (url.pathname === '/api/setup/walkthrough') return json(checklist(url))
    // On-premise the gateway protects Vibe, with or without a domain. On Cloudflare Vibe is a Worker with its own sign-in.
    const gateway = /^(blasto-)?vibe\.|:8085$/.test(url.host) && !deployed.includes('blasto-vibe')
    if (gateway && !options.headers?.Authorization) return json({}, 401)
    if (url.pathname === '/api/admin/invites') return json({ data: { invite: { code: 'INVITE-CODE' } } }, 201)
    if (/setup$|signup$/.test(url.pathname)) {
      if (owners.has(url.host)) return json({}, 409)
      owners.add(url.host)
    }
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
      if (args[0] === 'auth') return ok({ type: 'oauth', token: 'cloudflare-token' })
      if (line.includes('signature')) return ok({ account_id: 'account-1', timestamp: '1', signature: 'signed-proof' })
      if (args[0] === 'deploy') {
        entry.config = JSON.parse(fs.readFileSync(args[2], 'utf8'))
        entry.secrets = JSON.parse(fs.readFileSync(args[4], 'utf8'))
        deployed.push(entry.config.name)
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
      if (args[2] === 'permission-groups') return ok([{ id: 'other', name: 'D1 Read' }, { id: 'write', name: 'D1 Write' }])
      if (args[2] === 'create') return ok({ value: 'd1-only-token' })
    }
    return ok()
  }

  const queries = []
  const nowhere = { resolve4: () => Promise.reject(Error()), resolve6: () => Promise.reject(Error()), resolveCname: () => Promise.reject(Error()) }
  const create = (extra = {}) => {
    const installer = new Installer({
      dir: path.join(dir, 'state'), env: { BLASTO_STACK_GRANT: grantFile }, fetch, run, sleep: async () => {},
      resolverFor: async () => nowhere, busy: async () => false,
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
    installer.planetscale.tool = async () => 'pscale'
    return installer
  }
  return { dir, create, requests, commands, steps, questions, queries, grantFile }
}

module.exports = { world, grant, packages, checklist, json, tempDir, ids }
