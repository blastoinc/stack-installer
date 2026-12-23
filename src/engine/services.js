// Install order: Admin issues the invites that protect the first sign-in of the other apps.
const services = [
  { id: 'admin', name: 'Blasto Admin', host: 'admin', port: 8081 },
  { id: 'core', name: 'Blasto Core', host: 'core', port: 8765 },
  { id: 'bots', name: 'Blasto Bots', host: 'bots', port: 8082 },
  { id: 'pulse', name: 'Blasto Pulse', host: 'pulse', port: 8083 },
  { id: 'vibe', name: 'Blasto Vibe', host: 'vibe', port: 8085 },
  { id: 'command-center', name: 'Blasto Command Center', host: 'command', port: 8084 },
]
const workerName = id => id === 'command-center' ? 'blasto-command-center' : 'blasto-' + id
const byId = make => Object.fromEntries(services.map(service => [service.id, make(service)]))

const hostnames = (domain, prefix = '') => byId(service => prefix + service.host + '.' + domain)
const publicUrls = hosts => hosts ? byId(service => 'https://' + hosts[service.id])
  : byId(service => 'http://localhost:' + service.port)

function license(grant) {
  return {
    ADMIN_PUBLIC_URL: new URL(grant.license.server).origin,
    LICENSE_ED25519_PUBLIC_KEY: grant.license.public_key,
    ...(grant.license.tenant_id && { LICENSE_TENANT_ID: grant.license.tenant_id }),
  }
}

/** Worker variables and secrets per app. `database` is "hyperdrive" or "d1". */
function workerSettings({ grant, database, urls, secret }) {
  const licensed = license(grant)
  const invites = { ADMIN_API_URL: urls.admin }
  const protectedValues = {
    BLASTO_LICENSE_KEY: grant.license.key,
    BLASTO_INVITE_SERVICE_SECRET: secret('inviteService'),
    CORE_API_TOKEN: secret('coreToken'),
  }
  const { BLASTO_LICENSE_KEY, ...adminSecrets } = protectedValues
  const { CORE_API_TOKEN, ...vibeSecrets } = protectedValues
  return {
    admin: { vars: { BLASTO_DATABASE: database, ADMIN_PUBLIC_URL: urls.admin, CORE_URL: urls.core }, secrets: adminSecrets },
    core: {
      vars: { ...licensed, ...invites, BLASTO_DATABASE: database === 'd1' ? 'd1' : 'hyperdrive_mysql', BLASTO_PUBLIC_URL: urls.core },
      secrets: { ...protectedValues, CORE_SECRET_KEY: secret('coreKey') },
    },
    bots: { vars: { ...licensed, ...invites, DATABASE_PROVIDER: database, CORE_URL: urls.core }, secrets: protectedValues },
    pulse: { vars: { ...licensed, ...invites, STORAGE_BACKEND: database, CORE_URL: urls.core }, secrets: protectedValues },
    vibe: {
      vars: { ...licensed, ...invites, VIBE_DATABASE: database, BLASTO_ADMIN_URL: licensed.ADMIN_PUBLIC_URL },
      secrets: { ...vibeSecrets, VIBE_OWNER_KEY: secret('vibeOwner') },
    },
    'command-center': { vars: { ...licensed, STORAGE_BACKEND: database }, secrets: { BLASTO_LICENSE_KEY } },
  }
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
function nodeSettings({ grant, urls, secret, local, d1, mysql }) {
  const licensed = { ...license(grant), BLASTO_LICENSE_KEY: grant.license.key }
  const mode = { BLASTO_LOCAL_MODE: String(local) }
  const invites = { ADMIN_API_URL: urls.admin, BLASTO_INVITE_SERVICE_SECRET: secret('inviteService') }
  const core = { CORE_URL: urls.core, CORE_API_TOKEN: secret('coreToken') }
  const database = mysqlUrls({ secret, mysql })
  const trust = mysql?.ca && { NODE_EXTRA_CA_CERTS: mysqlCa }
  const port = id => String(services.find(service => service.id === id).port)
  const node = id => ({ ...mode, ...trust, PORT: port(id), STORAGE_BACKEND: 'mysql', DATABASE_URL: database[id] })
  return {
    admin: { ...node('admin'), ...core, ADMIN_PUBLIC_URL: urls.admin, BLASTO_INVITE_SERVICE_SECRET: secret('inviteService') },
    core: {
      ...mode, ...licensed, ...invites, BLASTO_PUBLIC_URL: urls.core,
      CORE_API_TOKEN: secret('coreToken'), CORE_SECRET_KEY: secret('coreKey'), BLASTO_ENABLE_LOCAL_WORKER: 'false',
      ...(d1 ? { BLASTO_DATABASE: 'd1', CF_ACCOUNT_ID: d1.accountId, D1_DATABASE_ID: d1.id, CF_API_TOKEN: d1.token }
        : { BLASTO_DATABASE: 'hyperdrive_mysql', MYSQL_URL: database.core }),
    },
    bots: { ...node('bots'), ...licensed, ...invites, ...core, PUBLIC_URL: urls.bots },
    pulse: { ...node('pulse'), ...licensed, ...invites, ...core },
    // Vibe has no sign-in of its own here. It listens on loopback behind the gateway, which asks for the password.
    vibe: {
      ...licensed, ...trust, BLASTO_LOCAL_MODE: 'false', VIBE_HOST: '127.0.0.1', PORT: '3000',
      BLASTO_ADMIN_URL: license(grant).ADMIN_PUBLIC_URL, VIBE_DATABASE: 'mysql', VIBE_DATABASE_URL: database.vibe,
    },
    'command-center': { ...node('command-center'), ...licensed },
  }
}

module.exports = {
  services, workerName, hostnames, publicUrls, workerSettings, nodeSettings, databases, mysqlCa, dockerHost,
}
