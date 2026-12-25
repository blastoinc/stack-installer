// Signing of release packages. docs/CODE_SIGNING.md explains the settings.
// `check` stops a signed or release build that lacks a setting. `linux` signs the finished packages.
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const settings = {
  darwin: ['MACOS_CERTIFICATE_P12', 'MACOS_CERTIFICATE_PASSWORD', 'APPLE_API_KEY_P8', 'APPLE_API_KEY_ID',
    'APPLE_API_ISSUER_ID', 'APPLE_TEAM_ID'],
  linux: ['LINUX_GPG_PRIVATE_KEY', 'LINUX_GPG_PASSPHRASE', 'LINUX_GPG_FINGERPRINT'],
  win32: ['AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_CERTIFICATE_PROFILE', 'AZURE_CLIENT_ID',
    'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID'],
}
const optional = { win32: ['AZURE_SIGNER_NAME'] }
const missing = (platform, env) => settings[platform].filter(name => !env[name]?.trim())
const packageName = /\.(AppImage|deb|tgz)$/

function fingerprintOf(value) {
  const fingerprint = String(value ?? '').replace(/\s+/g, '').toUpperCase()
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) throw Error('LINUX_GPG_FINGERPRINT must be the full 40-character fingerprint.')
  return fingerprint
}

function teamIdOf(value) {
  const team = String(value ?? '').trim()
  if (!/^[A-Z0-9]{10}$/.test(team)) throw Error('APPLE_TEAM_ID must be the 10-character Team ID.')
  return team
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function packagesIn(dir) {
  return fs.readdirSync(dir).filter(name => packageName.test(name)).sort().map(name => path.join(dir, name))
}

function signerOf(status) {
  const line = String(status).split('\n').find(row => row.includes('VALIDSIG'))
  return line ? line.trim().split(/\s+/).pop() : ''
}

/** Writes a detached signature next to every package, SHA256SUMS, and the public key that verifies them. */
function signLinux(dir, env) {
  const { LINUX_GPG_PRIVATE_KEY: key, LINUX_GPG_PASSPHRASE: passphrase } = env
  const fingerprint = fingerprintOf(env.LINUX_GPG_FINGERPRINT)
  const packages = packagesIn(dir)
  if (!packages.length) throw Error('No Linux packages in ' + dir)
  const homes = []
  const keyring = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gpg-'))
    homes.push(home)
    return (args, input) => execFileSync('gpg', ['--homedir', home, '--batch', '--yes', ...args],
      { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] })
  }
  try {
    const gpg = keyring(), customer = keyring()
    gpg(['--import'], key)
    try { gpg(['--list-secret-keys', fingerprint]) }
    catch { throw Error('The private key does not match LINUX_GPG_FINGERPRINT.') }
    const publicKey = path.join(dir, 'blasto-release-key.asc')
    fs.writeFileSync(publicKey, gpg(['--armor', '--export', fingerprint]))
    // An empty keyring with only the public key is what a customer has.
    customer(['--import', publicKey])
    const sign = file => {
      gpg(['--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--local-user', fingerprint, '--digest-algo', 'SHA512',
        '--armor', '--output', file + '.asc', '--detach-sign', file], passphrase)
      const status = customer(['--status-fd', '1', '--verify', file + '.asc', file])
      if (signerOf(status) !== fingerprint) throw Error('Unexpected signer for ' + path.basename(file) + '.')
    }
    for (const file of packages) sign(file)
    const sums = path.join(dir, 'SHA256SUMS')
    fs.writeFileSync(sums, packages.map(file => `${sha256File(file)}  ${path.basename(file)}`).join('\n') + '\n')
    sign(sums)
  } finally {
    for (const home of homes) {
      try { execFileSync('gpgconf', ['--homedir', home, '--kill', 'all']) } catch {}
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}

if (require.main === module) {
  const command = process.argv[2]
  const platform = command === 'linux' ? 'linux' : process.platform
  const names = missing(platform, process.env)
  if (names.length) {
    console.error(`Signing is on, but these GitHub secrets or variables are missing: ${names.join(', ')}. See docs/CODE_SIGNING.md.`)
    process.exit(1)
  }
  if (platform === 'darwin') {
    try { teamIdOf(process.env.APPLE_TEAM_ID) }
    catch (error) {
      console.error(error.message)
      process.exit(1)
    }
  }
  if (command === 'linux') {
    try { signLinux(process.argv[3] || 'dist', process.env) }
    catch (error) {
      console.error(error.message)
      process.exit(1)
    }
  }
}

module.exports = { settings, optional, missing, signLinux, fingerprintOf, teamIdOf }
