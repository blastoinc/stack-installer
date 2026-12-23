const fs = require('node:fs')
const path = require('node:path')
const { services, databases, nodeSettings } = require('./services')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')
const port = id => services.find(service => service.id === id).port

// All apps share the gateway's network, so http://localhost:8081 means the same app to a browser
// on this computer and to the other apps. The database stays outside and is never published.
function composeFile({ grant, hosts, urls, secret, d1 }) {
  const settings = nodeSettings({ grant, urls, secret, local: !hosts, d1 })
  const app = ({ id }) => ({
    image: grant.release.images[id],
    restart: 'unless-stopped',
    network_mode: 'service:gateway',
    depends_on: { gateway: { condition: 'service_started' }, mysql: { condition: 'service_healthy' } },
    environment: settings[id],
    volumes: [id + '-data:/data'],
  })
  const file = {
    name: 'blasto-stack',
    services: {
      gateway: {
        image: 'caddy:2',
        restart: 'unless-stopped',
        ports: hosts ? ['80:80', '443:443'] : services.map(service => `127.0.0.1:${service.port}:${service.port}`),
        // Apps reach each other on their public addresses without leaving this server.
        ...(hosts && { networks: { default: { aliases: Object.values(hosts) } } }),
        volumes: ['./Caddyfile:/etc/caddy/Caddyfile:ro', 'gateway-data:/data'],
      },
      mysql: {
        image: 'mysql:8.4',
        restart: 'unless-stopped',
        environment: { MYSQL_RANDOM_ROOT_PASSWORD: 'yes', MYSQL_USER: 'blasto', MYSQL_PASSWORD: secret('mysql') },
        volumes: ['mysql-data:/var/lib/mysql', './init.sql:/docker-entrypoint-initdb.d/blasto.sql:ro'],
        healthcheck: {
          // The temporary server used during the first start does not listen on TCP.
          test: ['CMD-SHELL', 'mysqladmin ping -h 127.0.0.1 -ublasto -p"$MYSQL_PASSWORD" --silent'],
          interval: '5s', timeout: '5s', retries: 60,
        },
      },
      ...Object.fromEntries(services.map(service => [service.id, app(service)])),
    },
    volumes: Object.fromEntries(['gateway-data', 'mysql-data', ...services.map(({ id }) => id + '-data')].map(name => [name, {}])),
  }
  // Compose reads JSON. A single dollar sign would start a variable.
  return JSON.stringify(file, null, 2).replaceAll('$', '$$$$') + '\n'
}

function caddyfile({ hosts, email, passwordHash }) {
  const vibe = `	basic_auth {
		${email} ${passwordHash}
	}
	reverse_proxy 127.0.0.1:3000 {
		header_up X-Blasto-User-Id ${email}
		header_up X-Blasto-Workspace-Id default
		header_up -Authorization
	}`
  if (!hosts) return `{\n	auto_https off\n	admin off\n}\n:${port('vibe')} {\n${vibe}\n}\n`
  const sites = services.map(({ id }) =>
    `${hosts[id]} {\n${id === 'vibe' ? vibe : '	reverse_proxy 127.0.0.1:' + port(id)}\n}\n`)
  return `{\n	email ${email}\n	admin off\n}\n` + sites.join('')
}

const initSql = () => databases.map(name =>
  `CREATE DATABASE IF NOT EXISTS ${name};\nGRANT ALL PRIVILEGES ON ${name}.* TO 'blasto'@'%';\n`).join('') +
  'USE website;\n' + billing

module.exports = { composeFile, caddyfile, initSql }
