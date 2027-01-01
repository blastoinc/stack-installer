// Checks a stack release from GitHub before its manifest becomes the current one. docs/MAINTAINERS.md explains the steps.
// Usage: node scripts/publish-stack.js <dir> <version> [current-release.json]
// It prints the images of the release, one per line, and changes nothing itself.
const fs = require('node:fs')
const path = require('node:path')
const { ask, constants } = require('../src/blasto-runtime')
const { trustedRelease } = require('../src/engine/release')
const { verify, checkSums } = require('./release-files')

const { releaseKey, artifacts } = constants()

/**
 * Accepts only what every installer would accept, for both places. `current` is the manifest that customers read now. A
 * release that is out keeps its content, so the same version may only be published again with the same signed text.
 */
function checkStack(dir, version, current, { env = process.env, key = releaseKey } = {}) {
  const release = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'))
  const { packages } = trustedRelease(release, 'cloudflare', key)
  const { version: offered, images } = trustedRelease(release, 'on-premise', key)
  if (offered !== version) throw Error(`This release has the version ${offered}`)
  const sums = checkSums(dir, env)
  for (const id of artifacts) {
    // The installer derives the address from this name.
    const name = path.posix.basename(packages[id].url)
    if (sums.get(name) !== packages[id].sha256) throw Error('The release has another ' + name)
    verify(dir, [name], env.LINUX_GPG_FINGERPRINT.replace(/\s/g, '').toUpperCase())
    if (!images[id].startsWith(`ghcr.io/blastoinc/${id}@`)) throw Error(`The image of ${id} must come from ghcr.io/blastoinc/${id}`)
  }
  if (current) {
    const { version: installed } = trustedRelease(current, 'cloudflare', key)
    ask('judge.mayInstall', { version: installed, offered })
    if (installed === offered && current.signed.statement !== release.signed.statement)
      throw Error(`Version ${version} is already published with other files. Release a new version instead.`)
  }
  return images
}
module.exports = { checkStack }

if (require.main === module) {
  const [dir, version, file] = process.argv.slice(2)
  try {
    if (!dir || !version) throw Error('Usage: node scripts/publish-stack.js <dir> <version> [current-release.json]')
    const images = checkStack(dir, version, file && JSON.parse(fs.readFileSync(file, 'utf8')))
    console.log(Object.values(images).join('\n'))
  } catch (error) {
    console.error(error.code ? `This release is refused: ${error.code}` : error.message)
    process.exitCode = 1
  }
}
