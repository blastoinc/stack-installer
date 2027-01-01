// Signs a release description, so that installed copies accept it as an update.
// Usage: node scripts/sign-release.js out/release/release.json
//        node scripts/sign-release.js --new-key
// RELEASE_IMAGES may hold the container images as JSON, {"core": "ghcr.io/blastoinc/core@sha256:..."}, and adds them first.
// The private key comes from RELEASE_ED25519_PRIVATE_KEY, as base64 of its PKCS8 form, and is never written or printed.
const crypto = require('node:crypto')
const fs = require('node:fs')
const { constants, strings } = require('../src/blasto-runtime')
const { trustedRelease } = require('../src/engine/release')

const { releaseKey, releaseSchema, artifacts } = constants()
const publicText = key => crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')

/** Returns the description with its signature. Every part must be there for each place that the release is for. */
function signRelease(description, privateKey, pinned = releaseKey) {
  const key = crypto.createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' })
  if (publicText(key) !== pinned) throw Error('This is not the private half of releaseKey in blasto/update.blasto')
  const { version, packages, images } = description
  const statement = JSON.stringify({ schema: releaseSchema, version,
    packages: Object.fromEntries(artifacts.filter(id => packages?.[id]).map(id => [id, packages[id].sha256])), images: strings(images) })
  const signed = { ...description, signed: { statement, signature: crypto.sign(null, Buffer.from(statement), key).toString('base64') } }
  // The same check that the installer makes, so that a release nobody could install never gets out.
  const places = [packages && 'cloudflare', images && 'on-premise'].filter(Boolean)
  if (!places.length) throw Error('The release has neither packages nor images')
  for (const place of places) trustedRelease(signed, place, pinned)
  return signed
}

function newKey(file) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') + '\n', { mode: 0o600, flag: 'wx' })
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
}

if (require.main === module) {
  const [file] = process.argv.slice(2)
  if (file === '--new-key') {
    console.log('Public key for releaseKey in blasto/update.blasto:\n' + newKey('release-key.private'))
    console.log('The private key is in release-key.private. Move it to the secret RELEASE_ED25519_PRIVATE_KEY and delete the file.')
  } else {
    const key = process.env.RELEASE_ED25519_PRIVATE_KEY
    if (!file || !key) throw Error('Pass the path of release.json and set RELEASE_ED25519_PRIVATE_KEY')
    const images = process.env.RELEASE_IMAGES?.trim() ? { images: JSON.parse(process.env.RELEASE_IMAGES) } : {}
    const description = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...images }
    fs.writeFileSync(file, JSON.stringify(signRelease(description, key.trim()), null, 2) + '\n')
    console.log('Signed ' + file)
  }
}

module.exports = { signRelease }
