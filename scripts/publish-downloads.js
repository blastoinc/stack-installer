// Signs the checksums of a release and publishes it at https://downloads.blasto.dev. docs/CODE_SIGNING.md explains the steps.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')

const bucket = 'blasto-downloads'
const site = 'https://downloads.blasto.dev'
const folder = 'stack-installer'
// blasto.dev links to these names, so a new version needs no change there. Never rename one.
const latest = version => ({
  'Blasto-Stack-mac-arm64.dmg': `Blasto-Stack-${version}-mac-arm64.dmg`,
  'Blasto-Stack-mac-x64.dmg': `Blasto-Stack-${version}-mac-x64.dmg`,
  'Blasto-Stack-windows-x64.exe': `Blasto-Stack-${version}-win-x64.exe`,
  'Blasto-Stack-linux-x64.AppImage': `Blasto-Stack-${version}-linux-x86_64.AppImage`,
  'Blasto-Stack-linux-x64.deb': `Blasto-Stack-${version}-linux-amd64.deb`
})
// The app does not update itself, so it has no update files.
const feeds = []

const SUMS = 'SHA256SUMS'
const PUBLIC_KEY = 'blasto-release-key.asc'
const digest = (file, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(fs.readFileSync(file)).digest(encoding)

function temporary(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'))
  try { return run(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

function fingerprintOf(env) {
  const fingerprint = String(env.LINUX_GPG_FINGERPRINT || '').replace(/\s/g, '').toUpperCase()
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) throw Error('LINUX_GPG_FINGERPRINT must be the full 40-character fingerprint.')
  return fingerprint
}

function withKey(key, run) {
  return temporary(home => {
    const gpg = (args, input = '') => execFileSync('gpg', ['--homedir', home, '--batch', '--yes', ...args],
      { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] })
    try {
      gpg(['--import'], key)
      return run(gpg)
    } finally { spawnSync('gpgconf', ['--homedir', home, '--kill', 'all']) }
  })
}

// Checks signatures as a customer would, with only the public key.
function verify(dir, names, fingerprint) {
  withKey(fs.readFileSync(path.join(dir, PUBLIC_KEY)), gpg => {
    for (const name of names) {
      const file = path.join(dir, name)
      const status = gpg(['--status-fd', '1', '--verify', file + '.asc', file])
      // VALIDSIG ends with the primary key fingerprint, including when a subkey signed.
      const valid = status.split('\n').find(line => line.startsWith('[GNUPG:] VALIDSIG '))
      if (valid?.trim().split(' ').pop() !== fingerprint) throw Error('Unexpected signing key for ' + name)
    }
  })
}

function requireFiles(names, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Enter a version such as 1.0.0')
  for (const name of [...Object.values(latest(version)), ...feeds])
    if (!names.includes(name)) throw Error('The release has no ' + name)
}

// The signed build covers only the Linux packages with checksums. This covers every file.
function checksums(dir, version, env = process.env) {
  const fingerprint = fingerprintOf(env)
  const names = fs.readdirSync(dir).filter(name => name !== SUMS && name !== SUMS + '.asc').sort()
  requireFiles(names, version)
  verify(dir, names.filter(name => /\.(AppImage|deb)$/.test(name)), fingerprint)
  const sums = path.join(dir, SUMS)
  fs.writeFileSync(sums, names.map(name => `${digest(path.join(dir, name))}  ${name}\n`).join(''))
  withKey(env.LINUX_GPG_PRIVATE_KEY, gpg => gpg(['--pinentry-mode', 'loopback', '--passphrase-fd', '0',
    '--local-user', fingerprint, '--armor', '--output', sums + '.asc', '--detach-sign', sums], env.LINUX_GPG_PASSPHRASE + '\n'))
  verify(dir, [SUMS], fingerprint)
}

function checkRelease(dir, version, env) {
  verify(dir, [SUMS], fingerprintOf(env))
  const listed = fs.readFileSync(path.join(dir, SUMS), 'utf8').trim().split('\n').map(line => line.split('  '))
  for (const [sum, name] of listed)
    if (path.basename(name) !== name || digest(path.join(dir, name)) !== sum) throw Error('Checksum differs for ' + name)
  const names = listed.map(([, name]) => name)
  requireFiles(names, version)
  return names
}

// GitHub's Linux runners include the AWS CLI. R2 accepts it, and a key that reaches only this bucket works
// only through that interface.
function aws(...args) {
  const { status, error, stderr } = spawnSync('aws', ['s3api', ...args, '--bucket', bucket], {
    encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, AWS_DEFAULT_REGION: 'auto', AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
      AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required' }
  })
  if (error) throw error
  return { ok: status === 0, problem: stderr }
}

function put(run, key, file, cache, ...options) {
  const { ok, problem } = run('put-object', '--key', key, '--body', file, '--cache-control', cache,
    '--content-type', 'application/octet-stream', ...options)
  if (!ok) throw Error('Could not upload ' + key + '\n' + problem)
  console.log('Uploaded ' + key)
}

// The checksums are the last file of a version, so finding them means that the version is complete.
function published(run, key) {
  return temporary(dir => {
    const file = path.join(dir, SUMS)
    const { ok, problem } = run('get-object', '--key', key, file)
    if (ok) return fs.readFileSync(file, 'utf8')
    if (problem.includes('(NoSuchKey)')) return null
    throw Error('Could not read ' + key + '\n' + problem)
  })
}

function publish(dir, version, env = process.env, run = aws) {
  const names = checkRelease(dir, version, env)
  const base = `${folder}/v${version}/`
  const existing = published(run, base + SUMS)
  if (existing === null)
    for (const name of [...names.filter(name => !/\.(yml|blockmap)$/.test(name)), SUMS + '.asc', SUMS])
      put(run, base + name, path.join(dir, name), 'public, max-age=31536000, immutable')
  else if (existing !== fs.readFileSync(path.join(dir, SUMS), 'utf8'))
    throw Error(`Version ${version} is already published with other files. Release a new version instead.`)
  // A download keeps the name of its version, which is the name in the checksums.
  for (const [name, source] of Object.entries(latest(version)))
    put(run, `${folder}/latest/${name}`, path.join(dir, source), 'no-cache',
      '--content-disposition', `attachment; filename="${source}"`)
  for (const name of [SUMS, SUMS + '.asc'])
    put(run, `${folder}/latest/${name}`, path.join(dir, name), 'no-cache')
}

// Asks the public address for each file, as a customer's browser would.
async function checkLinks(dir, version, request = fetch) {
  for (const [name, source] of Object.entries({ ...latest(version), [SUMS]: SUMS, [SUMS + '.asc']: SUMS + '.asc' })) {
    const url = `${site}/${folder}/latest/${name}`
    let answer
    try { answer = await request(url, { method: 'HEAD', redirect: 'error', headers: { 'accept-encoding': 'identity' } }) }
    catch { throw Error(`${site} does not answer. Connect it to the ${bucket} bucket as a custom domain.`) }
    const size = Number(answer.headers.get('content-length'))
    if (!answer.ok || size !== fs.statSync(path.join(dir, source)).size) throw Error(`${url} does not serve ${source}`)
    console.log('Available at ' + url)
  }
}
module.exports = { folder, feeds, latest, checksums, publish, checkLinks }

if (require.main === module) {
  const [command, dir, version] = process.argv.slice(2)
  ;(async () => {
    if (command === 'checksums') return checksums(dir, version)
    if (command !== 'publish') throw Error('Usage: node scripts/publish-downloads.js checksums|publish <dir> <version>')
    publish(dir, version)
    await checkLinks(dir, version)
  })().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
