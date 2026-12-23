// Optional signing of the packages. docs/SIGNING.md explains the settings.
// `check` stops a signed build that lacks a setting. `linux` signs the finished Linux packages.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const settings = {
  darwin: ['MAC_CERTIFICATE', 'MAC_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'],
  linux: ['LINUX_GPG_PRIVATE_KEY', 'LINUX_GPG_PASSPHRASE'],
  win32: ['AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_CERTIFICATE_PROFILE', 'AZURE_CLIENT_ID', 'AZURE_TENANT_ID',
    'AZURE_SUBSCRIPTION_ID', 'AZURE_SIGNER_NAME'],
}
const missing = (platform, env) => settings[platform].filter(name => !env[name]?.trim())

/** Writes a detached signature next to every package, and the public key that verifies them. */
function signLinux(dir, { LINUX_GPG_PRIVATE_KEY: key, LINUX_GPG_PASSPHRASE: passphrase }) {
  const packages = fs.readdirSync(dir).filter(name => /\.(AppImage|deb)$/.test(name)).map(name => path.join(dir, name))
  if (!packages.length) throw Error('No Linux packages in ' + dir)
  const homes = []
  const keyring = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gpg-'))
    homes.push(home)
    return (args, input) => execFileSync('gpg', ['--homedir', home, '--batch', '--yes', ...args], { input, stdio: ['pipe', 'pipe', 'inherit'] })
  }
  try {
    const gpg = keyring(), customer = keyring()
    gpg(['--import'], key)
    const publicKey = path.join(dir, 'blasto-signing-key.asc')
    fs.writeFileSync(publicKey, gpg(['--armor', '--export']))
    // An empty keyring with only the public key is what a customer has.
    customer(['--import', publicKey])
    for (const file of packages) {
      gpg(['--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--armor', '--output', file + '.asc', '--detach-sign', file], passphrase)
      customer(['--verify', file + '.asc', file])
    }
  } finally {
    for (const home of homes) {
      try { execFileSync('gpgconf', ['--homedir', home, '--kill', 'all']) } catch {}
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}

if (require.main === module) {
  const names = missing(process.platform, process.env)
  if (names.length) {
    console.error(`Signing is on, but these GitHub secrets or variables are missing: ${names.join(', ')}. See docs/SIGNING.md.`)
    process.exit(1)
  }
  if (process.argv[2] === 'linux') signLinux('dist', process.env)
}

module.exports = { settings, missing, signLinux }
