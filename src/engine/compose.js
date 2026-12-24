const fs = require('node:fs')
const path = require('node:path')
const { services, databases, nodeSettings, heartbeatTokens, mysqlCa, dockerHost } = require('./services')
const { fileServerPort, objectPath, fileServerIds } = require('./storage')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')
const port = id => services.find(service => service.id === id).port

// Vibe forgets a service five minutes after its last heartbeat. The tokens come from the environment, not from arguments.
// It logs only changes, because Vibe images without this route answer 404 every minute.
const heartbeat = `const { VIBE_URL, ...env } = process.env, last = {}
const note = (service, result) => { if (last[service] !== result) console.log(service, last[service] = result) }
const beat = () => { for (const service of ['worker', 'core', 'bots']) fetch(VIBE_URL + '/api/setup/heartbeat', {
  method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000), body: JSON.stringify({ service }),
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env['VIBE_' + service.toUpperCase() + '_TOKEN'] },
}).then(response => note(service, response.status), error => note(service, error.name)) }
beat()
setInterval(beat, 60000)`

// Split-out file servers keep objects on disk. Caddy sends each request to the next node.
const fileServer = `const http=require("http"),fs=require("fs"),path=require("path")
const root=process.env.OBJECT_STORAGE_PATH||"${objectPath}",token=process.env.FILE_SERVER_TOKEN
fs.mkdirSync(root,{recursive:true,mode:0o700})
const file=url=>{const key=decodeURIComponent((url||"").split("?")[0].replace(/^\\/objects\\//,""));if(!/^[A-Za-z0-9._-]+$/.test(key))throw Error();return path.join(root,key)}
http.createServer((req,res)=>{
  if(req.headers.authorization!=="Bearer "+token){res.writeHead(401);return res.end()}
  if(req.url==="/health"){res.end("ok");return}
  try{
    const name=file(req.url)
    if(req.method==="PUT"){const chunks=[];req.on("data",chunk=>chunks.push(chunk));req.on("end",()=>{fs.writeFileSync(name,Buffer.concat(chunks),{mode:0o600});res.writeHead(201);res.end()})}
    else if(req.method==="GET"){res.end(fs.readFileSync(name))}
    else if(req.method==="HEAD"){fs.accessSync(name);res.end()}
    else if(req.method==="DELETE"){fs.rmSync(name,{force:true});res.end()}
    else {res.writeHead(405);res.end()}
  }catch{res.writeHead(404);res.end()}
}).listen(Number(process.env.PORT||${fileServerPort + 1}),"0.0.0.0")`

// All apps share the gateway's network, so http://localhost:8081 means the same app to a browser
// on this computer and to the other apps. The database stays outside and is never published.
// `mysql` is a server that the customer already has. It replaces the database container.
function composeFile({ grant, safety, hosts, urls, secret, d1, mysql, storage, email, accountId, aiKeys }) {
  const settings = nodeSettings({ grant, urls, secret, local: !hosts, d1, mysql, storage, email, accountId, aiKeys })
  const localDisk = !storage || storage.storage === 'local'
  const nodes = storage?.storage === 'node' ? fileServerIds(storage.fileServers) : []
  const objectVolume = id => localDisk ? [storage?.storageDir ? `${storage.storageDir}:${objectPath}` : `objects-data:${objectPath}`] : []
  const internalPort = '8766'
  Object.assign(settings.core, safety.core)
  const app = ({ id }) => ({
    image: grant.release.images[id],
    restart: 'unless-stopped',
    network_mode: 'service:gateway',
    depends_on: { gateway: { condition: 'service_started' }, ...(!mysql && { mysql: { condition: 'service_healthy' } }) },
    environment: settings[id],
    ...(id === 'core' && { command: ['ui', '--host', '127.0.0.1', '--port', internalPort] }),
    volumes: [id + '-data:/data', ...objectVolume(id), ...(mysql?.ca ? [`./mysql-ca.pem:${mysqlCa}:ro`] : [])],
  })
  const file = {
    name: 'blasto-stack',
    services: {
      gateway: {
        image: 'caddy:2',
        restart: 'unless-stopped',
        ports: [...(hosts ? ['80:80', '443:443'] : services.map(service => `127.0.0.1:${service.port}:${service.port}`)),
          ...(nodes.length ? [`127.0.0.1:${fileServerPort}:${fileServerPort}`] : [])],
        // Apps reach each other on their public addresses without leaving this server.
        ...(hosts && { networks: { default: { aliases: Object.values(hosts) } } }),
        ...(mysql?.address === dockerHost && { extra_hosts: [dockerHost + ':host-gateway'] }),
        volumes: ['./Caddyfile:/etc/caddy/Caddyfile:ro', 'gateway-data:/data'],
      },
      ...(!mysql && { mysql: {
        image: 'mysql:8.4',
        restart: 'unless-stopped',
        environment: { MYSQL_RANDOM_ROOT_PASSWORD: 'yes', MYSQL_USER: 'blasto', MYSQL_PASSWORD: secret('mysql') },
        volumes: ['mysql-data:/var/lib/mysql', './init.sql:/docker-entrypoint-initdb.d/blasto.sql:ro'],
        healthcheck: {
          // The temporary server used during the first start does not listen on TCP.
          test: ['CMD-SHELL', 'mysqladmin ping -h 127.0.0.1 -ublasto -p"$MYSQL_PASSWORD" --silent'],
          interval: '5s', timeout: '5s', retries: 60,
        },
      } }),
      // Caddy and localhost clients still reach port 8765 in the shared network.
      'core-safety': {
        image: grant.release.images['core-safety'],
        restart: 'unless-stopped',
        network_mode: 'service:gateway',
        depends_on: ['core'],
        environment: { ...safety.vars, ...safety.secrets, HOST: '0.0.0.0', PORT: String(port('core')), UPSTREAM_CORE_URL: 'http://127.0.0.1:' + internalPort },
      },
      ...Object.fromEntries(services.map(service => [service.id, app(service)])),
      // Runs in the Vibe image, which has Node, and speaks to Vibe behind the gateway's password.
      'vibe-heartbeat': {
        image: grant.release.images.vibe,
        restart: 'unless-stopped',
        init: true,
        network_mode: 'service:gateway',
        depends_on: { vibe: { condition: 'service_started' } },
        entrypoint: ['node', '-e', heartbeat],
        environment: { VIBE_URL: 'http://127.0.0.1:' + settings.vibe.PORT, ...heartbeatTokens(secret) },
      },
      ...Object.fromEntries(nodes.map((id, index) => [id, {
        image: grant.release.images.vibe,
        restart: 'unless-stopped',
        init: true,
        network_mode: 'service:gateway',
        depends_on: { gateway: { condition: 'service_started' } },
        entrypoint: ['node', '-e', fileServer],
        environment: { PORT: String(fileServerPort + 1 + index), OBJECT_STORAGE_PATH: objectPath, FILE_SERVER_TOKEN: secret('fileServerToken') },
        volumes: [storage?.storageDir ? `${storage.storageDir}:${objectPath}` : `${id}-data:${objectPath}`],
      }])),
    },
    volumes: Object.fromEntries(['gateway-data', ...(mysql ? [] : ['mysql-data']), ...services.map(({ id }) => id + '-data'),
      ...(localDisk && !storage?.storageDir ? ['objects-data'] : []),
      ...nodes.filter(() => !storage?.storageDir).map(id => id + '-data')].map(name => [name, {}])),
  }
  // Compose reads JSON. A single dollar sign would start a variable.
  return JSON.stringify(file, null, 2).replaceAll('$', '$$$$') + '\n'
}

function caddyfile({ hosts, email, passwordHash, storage }) {
  const nodes = storage?.storage === 'node' ? fileServerIds(storage.fileServers) : []
  const files = nodes.length ? `:${fileServerPort} {\n	reverse_proxy ${nodes.map((_, index) => '127.0.0.1:' + (fileServerPort + 1 + index)).join(' ')} {\n		lb_policy round_robin\n	}\n}\n` : ''
  const vibe = `	basic_auth {
		${email} ${passwordHash}
	}
	reverse_proxy 127.0.0.1:3000 {
		header_up X-Blasto-User-Id ${email}
		header_up X-Blasto-Workspace-Id default
		header_up -Authorization
	}`
  if (!hosts) return `{\n	auto_https off\n	admin off\n}\n:${port('vibe')} {\n${vibe}\n}\n` + files
  const sites = services.map(({ id }) =>
    `${hosts[id]} {\n${id === 'vibe' ? vibe : '	reverse_proxy 127.0.0.1:' + port(id)}\n}\n`)
  return `{\n	email ${email}\n	admin off\n}\n` + sites.join('') + files
}

const initSql = () => databases.map(name =>
  `CREATE DATABASE IF NOT EXISTS ${name};\nGRANT ALL PRIVILEGES ON ${name}.* TO 'blasto'@'%';\n`).join('') +
  'USE website;\n' + billing

module.exports = { composeFile, caddyfile, initSql }
