const fs = require('node:fs')
const path = require('node:path')
const { write, strings } = require('../blasto-runtime')
const { settingsRequest } = require('./services')
const { fileServerPort, objectPath, storageIn } = require('./storage')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')

// blasto/compose.blasto writes the files. These two programs run in Node inside the containers, so they stay JavaScript.

// Vibe forgets a service five minutes after its last heartbeat. The tokens come from the environment, not from arguments.
// It logs only changes, because Vibe images without this route answer 404 every minute.
const heartbeat = `const { VIBE_URL, ...env } = process.env, last = {}
const note = (service, result) => { if (last[service] !== result) console.log(service, last[service] = result) }
const beat = () => { for (const service of ['worker', 'core', 'bots']) {
  const token = env['VIBE_' + service.toUpperCase() + '_TOKEN']
  if (!token) continue
  fetch(VIBE_URL + '/api/setup/heartbeat', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000), body: JSON.stringify({ service }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  }).then(response => note(service, response.status), error => note(service, error.name))
} }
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

/** `mysql` is a server that the customer already has. It replaces the database container. */
function composeFile({ grant, safety, hosts, ...options }) {
  const text = write('make.compose', {
    settings: settingsRequest({ ...options, grant, target: 'on-premise', local: !hosts }),
    images: strings(grant.release.images), hosts: strings(hosts),
    safetyCore: strings(safety.core), safety: strings({ ...safety.vars, ...safety.secrets }), scripts: { heartbeat, fileServer },
  })
  return JSON.stringify(JSON.parse(text), null, 2) + '\n'
}

const caddyfile = ({ hosts, email, passwordHash, storage, plan = '' }) =>
  write('make.caddyfile', { hosts: strings(hosts), email, passwordHash, storage: storageIn(storage), plan })

const initSql = (plan = '') => write('make.initSql', { billing, plan })

module.exports = { composeFile, caddyfile, initSql }
