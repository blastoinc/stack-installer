// Prepares the files of a GitHub Release of the installer app and checks them. docs/CODE_SIGNING.md explains the steps.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')

const site = 'https://github.com/blastoinc/stack-installer/releases/latest/download/'
// blasto.dev links to these names, so a new version needs no change there. Never rename one.
// GitHub serves a file only under its own name, so a release has each of these packages twice.
const latest = version => ({
  'Blasto-Stack-mac-arm64.dmg': `Blasto-Stack-${version}-mac-arm64.dmg`,
  'Blasto-Stack-mac-x64.dmg': `Blasto-Stack-${version}-mac-x64.dmg`,
  'Blasto-Stack-windows-x64.exe': `Blasto-Stack-${version}-win-x64.exe`,
  'Blasto-Stack-linux-x64.AppImage': `Blasto-Stack-${version}-linux-x86_64.AppImage`,
  'Blasto-Stack-linux-x64.deb': `Blasto-Stack-${version}-linux-amd64.deb`
})

const SUMS = 'SHA256SUMS'
const PUBLIC_KEY = 'blasto-release-key.asc'
const signed = /\.(AppImage|deb)$/
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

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

function requireFiles(names, version, wanted = Object.entries(latest(version)).flat()) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Enter a version such as 1.0.0')
  for (const name of wanted)
    if (!names.includes(name)) throw Error('The release has no ' + name)
}

// The signed build covers only the Linux packages with checksums. This covers every file, also the copies with a fixed name.
function checksums(dir, version, env = process.env) {
  const fingerprint = fingerprintOf(env)
  const listed = () => fs.readdirSync(dir).filter(name => name !== SUMS && name !== SUMS + '.asc').sort()
  requireFiles(listed(), version, Object.values(latest(version)))
  verify(dir, listed().filter(name => signed.test(name)), fingerprint)
  for (const [name, source] of Object.entries(latest(version)))
    for (const end of signed.test(name) ? ['', '.asc'] : ['']) fs.copyFileSync(path.join(dir, source + end), path.join(dir, name + end))
  const sums = path.join(dir, SUMS)
  fs.writeFileSync(sums, listed().map(name => `${digest(path.join(dir, name))}  ${name}\n`).join(''))
  withKey(env.LINUX_GPG_PRIVATE_KEY, gpg => gpg(['--pinentry-mode', 'loopback', '--passphrase-fd', '0',
    '--local-user', fingerprint, '--armor', '--output', sums + '.asc', '--detach-sign', sums], env.LINUX_GPG_PASSPHRASE + '\n'))
  verify(dir, [SUMS], fingerprint)
}

/** Checks the signed list and every file on it, and that nothing else is there. Returns the hashes by name. */
function checkSums(dir, env = process.env) {
  verify(dir, [SUMS], fingerprintOf(env))
  const sums = new Map(fs.readFileSync(path.join(dir, SUMS), 'utf8').trim().split('\n').map(line => line.split('  ').reverse()))
  for (const [name, sum] of sums)
    if (path.basename(name) !== name || digest(path.join(dir, name)) !== sum) throw Error('Checksum differs for ' + name)
  return sums
}

function checkRelease(dir, version, env) {
  const sums = checkSums(dir, env)
  requireFiles([...sums.keys()], version)
  for (const name of fs.readdirSync(dir))
    if (!sums.has(name) && name !== SUMS && name !== SUMS + '.asc') throw Error('The checksums do not cover ' + name)
  for (const [name, source] of Object.entries(latest(version)))
    if (sums.get(name) !== sums.get(source)) throw Error(`${name} is not a copy of ${source}`)
  verify(dir, [...sums.keys()].filter(name => signed.test(name)), fingerprintOf(env))
}

// Asks the public address for each file, as a customer's browser would.
async function checkLinks(dir, version, request = fetch) {
  for (const name of [...Object.keys(latest(version)), SUMS, SUMS + '.asc']) {
    const url = site + name
    let answer
    try { answer = await request(url, { method: 'HEAD', headers: { 'accept-encoding': 'identity' } }) }
    catch { throw Error(url + ' does not answer.') }
    const size = Number(answer.headers.get('content-length'))
    if (!answer.ok || size !== fs.statSync(path.join(dir, name)).size)
      throw Error(`${url} does not serve version ${version}. The repository must be public and this release the latest one.`)
    console.log('Available at ' + url)
  }
}
module.exports = { site, latest, verify, checksums, checkSums, checkRelease, checkLinks }

if (require.main === module) {
  const [command, dir, version] = process.argv.slice(2)
  const run = { checksums, check: checkRelease, links: checkLinks }[command]
  ;(async () => {
    if (!run) throw Error('Usage: node scripts/release-files.js checksums|check|links <dir> <version>')
    await run(dir, version)
  })().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
