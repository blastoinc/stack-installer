const { applyEmail } = require('./email')

// Install order: Core holds the only owner account, so the other apps can sign in as soon as they start.
const services = [
  { id: 'core', name: 'Blasto Core', host: 'core', port: 8765 },
  { id: 'admin', name: 'Blasto Admin', host: 'admin', port: 8081 },
  { id: 'bots', name: 'Blasto Bots', host: 'bots', port: 8082 },
  { id: 'pulse', name: 'Blasto Pulse', host: 'pulse', port: 8083 },
  { id: 'vibe', name: 'Blasto Vibe', host: 'vibe', port: 8085 },
  { id: 'command-center', name: 'Blasto Command Center', host: 'command', port: 8084 },
]
// Small Workers that the installer brings itself. Each one supports an app.
const companions = [{ id: 'vibe-heartbeat', app: 'vibe' }, { id: 'file-server', app: 'core' }]
const workerName = id => id === 'command-center' ? 'blasto-command-center' : 'blasto-' + id
const byId = make => Object.fromEntries(services.map(service => [service.id, make(service)]))

const hostnames = (domain, prefix = '') => byId(service => prefix + service.host + '.' + domain)
const publicUrls = hosts => hosts ? byId(service => 'https://' + hosts[service.id])
  : byId(service => 'http://localhost:' + service.port)

/**
 * Apps that sign in through Core. Two cannot do it yet: the Vibe image has no sign-in pages, so the gateway keeps
 * protecting it on-premise, and Command Center accepts only a Core with an HTTPS address.
 */
const ssoApps = (target, urls) => services.map(({ id }) => id).filter(id => id !== 'core' &&
  !(id === 'vibe' && target === 'on-premise') && !(id === 'command-center' && !urls.core.startsWith('https:')))

const ssoPath = '/api/auth/sso/'
const ssoSecret = (id, secret) => secret('sso-' + id)

/** The OpenID Connect client of an app in Core. Every app uses the same three addresses. */
const ssoClient = (id, urls) => ({
  client_id: id, app: id.replace('-', '_'), name: services.find(service => service.id === id).name, public: false,
  redirect_uris: [urls[id] + ssoPath + 'callback'], post_logout_redirect_uris: [urls[id] + '/'],
  backchannel_logout_uri: urls[id] + ssoPath + 'backchannel-logout',
})

/**
 * The desktop and mobile apps as clients in Core, the same in every install. They are public: an app on a customer's
 * device cannot keep a secret, so they have none and use PKCE. Core accepts any port in place of the star.
 */
const nativeClients = [
  { id: 'vibe', name: 'Blasto Vibe', link: 'blasto-vibe://auth/callback', desktopLink: true },
  { id: 'bots', name: 'Blasto Bots', link: 'blasto-bots://auth/callback', desktopLink: true },
  { id: 'pulse', name: 'Blasto Pulse', link: 'blasto-pulse://auth/callback', desktopLink: true },
  { id: 'command-center', name: 'Command Center', link: 'blasto-command-center://auth/callback', desktopLink: false },
].flatMap(({ id, name, link, desktopLink }) => {
  const app = id.replace('-', '_')
  return [
    { client_id: id + '-desktop', app, name: name + ' Desktop', public: true,
      redirect_uris: ['http://127.0.0.1:*/auth/callback', ...(desktopLink ? [link] : [])], post_logout_redirect_uris: [] },
    { client_id: id + '-mobile', app, name: name + ' Mobile', public: true,
      redirect_uris: [link], post_logout_redirect_uris: [link] },
  ]
})

function license(grant) {
  return {
    ADMIN_PUBLIC_URL: new URL(grant.license.server).origin,
    LICENSE_ED25519_PUBLIC_KEY: grant.license.public_key,
    ...(grant.license.tenant_id && { LICENSE_TENANT_ID: grant.license.tenant_id }),
  }
}

/** One token per service that reports to Vibe. Vibe and the heartbeat sender hold the same three. */
const heartbeatTokens = secret => ({
  VIBE_WORKER_TOKEN: secret('vibeWorkerToken'), VIBE_CORE_TOKEN: secret('vibeCoreToken'), VIBE_BOTS_TOKEN: secret('vibeBotsToken'),
})

/** Public addresses of the other apps, so every app switcher can link to them. */
const appLinks = urls => ({
  COMMAND_CENTER_URL: urls['command-center'], CORE_URL: urls.core, VIBE_URL: urls.vibe, PULSE_URL: urls.pulse, BOTS_URL: urls.bots,
})

/** Worker variables and secrets per app and companion. `database` is "hyperdrive" or "d1". */
function workerSettings({ grant, database, urls, secret, storage, email, target = 'cloudflare', accountId }) {
  const licensed = license(grant)
  const invites = { ADMIN_API_URL: urls.admin }
  const protectedValues = {
    BLASTO_LICENSE_KEY: grant.license.key,
    BLASTO_INVITE_SERVICE_SECRET: secret('inviteService'),
    CORE_API_TOKEN: secret('coreToken'),
  }
  const { BLASTO_LICENSE_KEY, ...adminSecrets } = protectedValues
  const { CORE_API_TOKEN, ...vibeSecrets } = protectedValues
  const settings = {
    admin: { vars: { BLASTO_DATABASE: database, ADMIN_PUBLIC_URL: urls.admin, CORE_URL: urls.core }, secrets: adminSecrets },
    core: {
      vars: { ...licensed, ...invites, BLASTO_DATABASE: database === 'd1' ? 'd1' : 'hyperdrive_mysql', BLASTO_PUBLIC_URL: urls.core },
      secrets: { ...protectedValues, CORE_SECRET_KEY: secret('coreKey'), BLASTO_INVITE_CODES: secret('coreInvite') },
    },
    bots: { vars: { ...licensed, ...invites, DATABASE_PROVIDER: database, CORE_URL: urls.core, VIBE_URL: urls.vibe }, secrets: protectedValues },
    pulse: {
      vars: { ...licensed, ...invites, STORAGE_BACKEND: database, CORE_URL: urls.core, VIBE_URL: urls.vibe }, secrets: protectedValues,
    },
    vibe: {
      vars: { ...licensed, ...invites, VIBE_DATABASE: database, BLASTO_ADMIN_URL: licensed.ADMIN_PUBLIC_URL, CORE_URL: urls.core },
      secrets: { ...vibeSecrets, ...heartbeatTokens(secret), VIBE_OWNER_KEY: secret('vibeOwner') },
    },
    'vibe-heartbeat': { vars: { VIBE_URL: urls.vibe }, secrets: heartbeatTokens(secret) },
    'command-center': { vars: { ...licensed, STORAGE_BACKEND: database }, secrets: { BLASTO_LICENSE_KEY } },
  }
  // Switcher links. Admin and Command Center do not call Core with CORE_API_TOKEN, so they only get the addresses.
  for (const id of ['admin', 'bots', 'pulse', 'command-center']) Object.assign(settings[id].vars, appLinks(urls))
  if (storage) {
    const { objectVars, objectSecrets } = require('./storage')
    const vars = objectVars(storage, { target: 'cloudflare' })
    const extra = objectSecrets(storage, { env: storage.env, secret })
    for (const id of [...services.map(({ id }) => id)]) {
      Object.assign(settings[id].vars, vars)
      Object.assign(settings[id].secrets, extra)
    }
  }
  for (const id of ssoApps('cloudflare', urls)) {
    Object.assign(settings[id].vars, { CORE_SSO_URL: urls.core, CORE_SSO_CLIENT_ID: id })
    settings[id].secrets = { ...settings[id].secrets, CORE_SSO_CLIENT_SECRET: ssoSecret(id, secret) }
  }
  applyEmail(settings, email, { target, accountId, secret: email?.emailSecret })
  return settings
}

/** Tables that show that an app has set up its D1 database. A name that starts with _ is an ending. */
const d1Tables = {
  admin: ['blasto_admin_records', 'blasto_admin_meta'],
  core: ['_state', '_checkpoints', '_health'],
  bots: ['bots_kv', 'bots_meta'],
  pulse: ['pulse_kv', 'pulse_meta'],
  vibe: ['vibe_documents', 'vibe_document_parts'],
  'command-center': ['cc_tenant', 'cc_snapshot', 'cc_audit', 'cc_license'],
  website: ['billing_records'],
}

const databases = ['core', 'admin', 'bots', 'pulse', 'command_center', 'vibe', 'website']
const databaseOf = id => id.replace('-', '_')

const mysqlCa = '/etc/blasto/mysql-ca.pem'
// The name under which containers reach the computer they run on.
const dockerHost = 'host.docker.internal'

/** Database addresses for containers. `mysql` is the customer's own server. Each app names its encryption settings differently. */
function mysqlUrls({ secret, mysql }) {
  const { user, password, address, port } = mysql ?? { user: 'blasto', password: secret('mysql'), address: 'mysql', port: 3306 }
  const driver = 'allowPublicKeyRetrieval=true'
  const query = mysql?.encryption === 'verified' ? {
    admin: 'ssl=' + encodeURIComponent('{"verifyIdentity":true}'), vibe: 'ssl=' + encodeURIComponent('{"verifyIdentity":true}'),
    bots: 'ssl=true', pulse: 'sslmode=verify-full', 'command-center': 'sslmode=verify-full',
    core: 'ssl_ca=' + (mysql.ca ? mysqlCa : '/etc/ssl/certs/ca-certificates.crt'),
  } : { admin: driver, vibe: driver, bots: 'ssl=false', pulse: 'sslmode=disable', 'command-center': 'sslmode=disable' }
  return byId(({ id }) => `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${address}:${port}/` +
    (mysql?.database ?? databaseOf(id)) + (query[id] ? '?' + query[id] : ''))
}

/** Container settings per app. The Node servers use other names than the Workers. */
function nodeSettings({ grant, urls, secret, local, d1, mysql, storage, email, accountId }) {
  const licensed = { ...license(grant), BLASTO_LICENSE_KEY: grant.license.key }
  const mode = { BLASTO_LOCAL_MODE: String(local) }
  const invites = { ADMIN_API_URL: urls.admin, BLASTO_INVITE_SERVICE_SECRET: secret('inviteService') }
  const core = { CORE_URL: urls.core, CORE_API_TOKEN: secret('coreToken') }
  const links = { ...core, VIBE_URL: urls.vibe }
  const database = mysqlUrls({ secret, mysql })
  const trust = mysql?.ca && { NODE_EXTRA_CA_CERTS: mysqlCa }
  const port = id => String(services.find(service => service.id === id).port)
  const node = id => ({ ...mode, ...trust, PORT: port(id), STORAGE_BACKEND: 'mysql', DATABASE_URL: database[id] })
  const settings = {
    admin: { ...node('admin'), ...core, ADMIN_PUBLIC_URL: urls.admin, BLASTO_INVITE_SERVICE_SECRET: secret('inviteService') },
    core: {
      ...mode, ...licensed, ...invites, BLASTO_PUBLIC_URL: urls.core,
      CORE_API_TOKEN: secret('coreToken'), CORE_SECRET_KEY: secret('coreKey'), BLASTO_ENABLE_LOCAL_WORKER: 'false',
      BLASTO_INVITE_CODES: secret('coreInvite'),
      ...(d1 ? { BLASTO_DATABASE: 'd1', CF_ACCOUNT_ID: d1.accountId, D1_DATABASE_ID: d1.id, CF_API_TOKEN: d1.token }
        : { BLASTO_DATABASE: 'hyperdrive_mysql', MYSQL_URL: database.core }),
    },
    bots: { ...node('bots'), ...licensed, ...invites, ...links, PUBLIC_URL: urls.bots },
    pulse: { ...node('pulse'), ...licensed, ...invites, ...links },
    // The Vibe image has no sign-in pages. It listens on loopback behind the gateway, which asks for the password.
    vibe: {
      ...licensed, ...trust, BLASTO_LOCAL_MODE: 'false', VIBE_HOST: '127.0.0.1', PORT: '3000',
      BLASTO_ADMIN_URL: license(grant).ADMIN_PUBLIC_URL, VIBE_DATABASE: 'mysql', VIBE_DATABASE_URL: database.vibe,
      CORE_URL: urls.core, ...heartbeatTokens(secret),
    },
    'command-center': { ...node('command-center'), ...licensed },
  }
  for (const id of ['admin', 'bots', 'pulse', 'command-center']) Object.assign(settings[id], appLinks(urls))
  for (const id of ssoApps('on-premise', urls))
    Object.assign(settings[id], { CORE_SSO_URL: urls.core, CORE_SSO_CLIENT_ID: id, CORE_SSO_CLIENT_SECRET: ssoSecret(id, secret) })
  if (storage) {
    const { objectVars, objectSecrets } = require('./storage')
    const extra = { ...objectVars(storage, { target: 'on-premise', secret }), ...objectSecrets(storage, { env: storage.env, secret }) }
    for (const id of Object.keys(settings)) Object.assign(settings[id], extra)
  }
  applyEmail(settings, email, { target: 'on-premise', accountId, secret: email?.emailSecret })
  return settings
}

module.exports = {
  services, companions, workerName, hostnames, publicUrls, workerSettings, nodeSettings, heartbeatTokens, appLinks, d1Tables, databases, mysqlCa,
  dockerHost, ssoApps, ssoPath, ssoSecret, ssoClient, nativeClients,
}
