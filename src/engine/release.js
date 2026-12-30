const crypto = require('node:crypto')
const fs = require('node:fs')
const { ask, write, strings, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')

const { manifestUrl } = constants()

function signatureValid({ statement, signature }, key) {
  try {
    const publicKey = { key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }
    return crypto.verify(null, Buffer.from(statement), publicKey, Buffer.from(signature, 'base64'))
  } catch { return false }
}

/**
 * Reads the manifest of the current release. It is a public file, and the request says nothing about who asks. People who
 * build Blasto can name a local one in BLASTO_STACK_RELEASE. Its packages have the path of a `file`.
 */
async function currentRelease({ fetch, env }) {
  if (env.BLASTO_STACK_RELEASE) return { release: JSON.parse(fs.readFileSync(env.BLASTO_STACK_RELEASE, 'utf8')), local: true }
  let status = '', text
  try {
    const response = await fetch(manifestUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) })
    text = await response.text()
    status = String(response.status)
  } catch { /* No answer has its own reason. */ }
  ask('text.manifest', status)
  try { return { release: JSON.parse(text), local: false } } catch { throw new Stop('releaseUnsigned') }
}

/**
 * Checks the signature of a release and returns it with the hashes and images from the signed text only. The rest of a
 * manifest is never used: the address of a package follows from the signed version, and only a `local` release has files.
 */
function trustedRelease(release, target, key, { local = false } = {}) {
  const signed = Boolean(key) && signatureValid(release?.signed ?? {}, key)
  const { schema, version, packages, images } = signed ? JSON.parse(release.signed.statement) : {}
  ask('judge.release', { signed, offered: String(release?.version ?? ''), target,
    statement: { schema: String(schema ?? ''), version: String(version ?? ''), packages: strings(packages), images: strings(images) } })
  if (target !== 'cloudflare') return { version, images }
  const from = id => {
    if (!local) return { url: write('ask.packageUrl', { version, id }) }
    if (!release.packages?.[id]) throw new Stop('packageMissing', { app: id })
    return { file: release.packages[id].file }
  }
  return { version, packages: Object.fromEntries(Object.entries(packages).map(([id, sha256]) => [id, { ...from(id), sha256 }])) }
}

module.exports = { currentRelease, trustedRelease }
