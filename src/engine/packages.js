const fs = require('node:fs')
const crypto = require('node:crypto')
const path = require('node:path')
const { ask, strings } = require('../blasto-runtime')
const { Stop } = require('./stop')

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')

async function download(fetch, url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(300000) })
    if (!response.ok) throw Error(String(response.status))
    return Buffer.from(await response.arrayBuffer())
  } catch { throw new Stop('downloadFailed') }
}

/** Downloads one app, checks its hash and unpacks it. Returns its folder and manifest. */
async function unpackPackage({ store, fetch }, id, item) {
  if (!item) throw new Stop('packageMissing', { app: id })
  const dir = store.path('packages', id + '-' + item.sha256.slice(0, 16))
  const manifestFile = path.join(dir, 'blasto-package.json')
  if (!fs.existsSync(manifestFile)) {
    const data = item.file ? fs.readFileSync(item.file) : await download(fetch, item.url)
    if (sha256(data) !== item.sha256) throw new Stop('downloadDamaged')
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const archive = dir + '.tgz'
    fs.writeFileSync(archive, data, { mode: 0o600 })
    await require('tar').x({ file: archive, cwd: dir, strict: true })
    fs.rmSync(archive)
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  if (!ask('ask.package', strings({ schema: manifest.schema, id: manifest.id, wanted: id }))) throw new Stop('downloadDamaged')
  return { dir, manifest }
}

module.exports = { unpackPackage, download, sha256 }
