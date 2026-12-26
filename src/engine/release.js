const crypto = require('node:crypto')
const { ask, strings } = require('../blasto-runtime')
const { Stop } = require('./stop')

function signatureValid({ statement, signature }, key) {
  try {
    const publicKey = { key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }
    return crypto.verify(null, Buffer.from(statement), publicKey, Buffer.from(signature, 'base64'))
  } catch { return false }
}

/**
 * Checks the signature of a release and returns it with the hashes and images from the signed text only.
 * The account service may still choose the download links, but not what is accepted from them.
 */
function trustedRelease(release, target, key) {
  const signed = Boolean(key) && signatureValid(release?.signed ?? {}, key)
  const { schema, version, packages, images } = signed ? JSON.parse(release.signed.statement) : {}
  ask('judge.release', { signed, offered: String(release?.version ?? ''), target,
    statement: { schema: String(schema ?? ''), version: String(version ?? ''), packages: strings(packages), images: strings(images) } })
  if (target !== 'cloudflare') return { ...release, version, packages: undefined, images }
  for (const id of Object.keys(packages)) if (!release.packages?.[id]) throw new Stop('packageMissing', { app: id })
  return { ...release, version, images: undefined,
    packages: Object.fromEntries(Object.entries(packages).map(([id, sha256]) => [id, { ...release.packages[id], sha256 }])) }
}

module.exports = { trustedRelease }
