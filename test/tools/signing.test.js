// Runs in CI, where GPG is available. Signs with a key that exists only during the test.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { tempDir } = require('../helpers')
const { signLinux } = require('../../scripts/signing')

const passphrase = 'only for this test'

function fingerprintFrom(text) {
  return text.split('\n').find(line => line.startsWith('fpr:')).split(':')[9]
}

test('Linux packages get signatures that a customer can verify', () => {
  const home = tempDir(), dist = tempDir()
  const gpg = (args, input) => execFileSync('gpg', ['--homedir', home, '--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', ...args],
    { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  gpg(['--quick-generate-key', 'Test <test@example.com>', 'ed25519', 'sign', '1d'], passphrase)
  const fingerprint = fingerprintFrom(gpg(['--list-keys', '--with-colons']))
  const env = {
    LINUX_GPG_PRIVATE_KEY: gpg(['--armor', '--export-secret-keys'], passphrase),
    LINUX_GPG_PASSPHRASE: passphrase,
    LINUX_GPG_FINGERPRINT: fingerprint,
  }
  assert.throws(() => signLinux(dist, env), /No Linux packages/)
  for (const name of ['app.deb', 'app.AppImage', 'app.tgz']) fs.writeFileSync(path.join(dist, name), name)
  assert.throws(() => signLinux(dist, { ...env, LINUX_GPG_PASSPHRASE: 'wrong' }))
  assert.throws(() => signLinux(dist, { ...env, LINUX_GPG_FINGERPRINT: 'A'.repeat(40) }), /does not match LINUX_GPG_FINGERPRINT/)
  signLinux(dist, env)
  assert.deepEqual(fs.readdirSync(dist).sort(), [
    'SHA256SUMS', 'SHA256SUMS.asc', 'app.AppImage', 'app.AppImage.asc', 'app.deb', 'app.deb.asc',
    'app.tgz', 'app.tgz.asc', 'blasto-release-key.asc',
  ])
  assert.match(fs.readFileSync(path.join(dist, 'blasto-release-key.asc'), 'utf8'), /^-----BEGIN PGP PUBLIC KEY BLOCK-----/)
  assert.match(fs.readFileSync(path.join(dist, 'SHA256SUMS'), 'utf8'), / {2}app\.tgz\n/)
  gpg(['--verify', path.join(dist, 'SHA256SUMS.asc'), path.join(dist, 'SHA256SUMS')], '')
  gpg(['--verify', path.join(dist, 'app.tgz.asc'), path.join(dist, 'app.tgz')], '')

  fs.appendFileSync(path.join(dist, 'app.deb'), 'changed')
  assert.throws(() => gpg(['--verify', path.join(dist, 'app.deb.asc'), path.join(dist, 'app.deb')], ''))
})
