const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { settings, optional, missing, teamIdOf } = require('../scripts/signing')
const { signRelease } = require('../scripts/sign-release')
const { trustedRelease } = require('../src/engine/release')
const { artifacts } = require('../src/blasto-runtime').constants()

const root = path.join(__dirname, '..')
const read = name => fs.readFileSync(path.join(root, name), 'utf8')

test('a release is signed only with the pinned key and with every part', () => {
  const pair = crypto.generateKeyPairSync('ed25519')
  const text = (key, type) => key.export({ type, format: 'der' }).toString('base64')
  const secret = text(pair.privateKey, 'pkcs8'), pinned = text(pair.publicKey, 'spki')
  const hash = '0a'.repeat(32)
  const packages = Object.fromEntries(artifacts.map(id => [id, { file: id + '.tgz', sha256: hash }]))
  const images = Object.fromEntries(artifacts.map(id => [id, `ghcr.io/blastoinc/${id}@sha256:${hash}`]))
  const description = { version: '1.1.0', packages, images }
  const signed = signRelease(description, secret, pinned)
  assert.equal(trustedRelease(signed, 'on-premise', pinned).images.core, images.core)
  assert.deepEqual(trustedRelease(signRelease({ version: '1.1.0', packages }, secret, pinned), 'cloudflare', pinned).packages,
    Object.fromEntries(artifacts.map(id => [id, { sha256: hash,
      url: `https://github.com/blastoinc/stack-installer/releases/download/stack-v1.1.0/blasto-${id}-1.1.0.tgz` }])))
  assert.throws(() => signRelease(description, text(crypto.generateKeyPairSync('ed25519').privateKey, 'pkcs8'), pinned), /private half/)
  assert.throws(() => signRelease(description, secret), /private half/)
  assert.throws(() => signRelease({ ...description, images: { ...images, core: 'ghcr.io/blastoinc/core:1.1.0' } }, secret, pinned), { code: 'releaseIncomplete' })
  assert.throws(() => signRelease({ ...description, packages: { ...packages, core: undefined } }, secret, pinned), { code: 'releaseIncomplete' })
  assert.throws(() => signRelease({ version: '1.1.0' }, secret, pinned), /neither/)
  const workflow = read('.github/workflows/stack-release.yml')
  assert.match(workflow, /RELEASE_ED25519_PRIVATE_KEY: \$\{\{ secrets\.RELEASE_ED25519_PRIVATE_KEY \}\}/)
  assert.ok(read('docs/MAINTAINERS.md').includes('`RELEASE_ED25519_PRIVATE_KEY`'))
})

test('a signed build without its settings stops and names them', () => {
  const env = { ...process.env }
  for (const name of Object.values(settings).flat()) delete env[name]
  const { status, stderr } = spawnSync(process.execPath, [path.join(root, 'scripts/signing.js'), 'check'], { env, encoding: 'utf8' })
  assert.equal(status, 1)
  for (const name of settings[process.platform]) assert.ok(stderr.includes(name), name)
  assert.match(stderr, /docs\/CODE_SIGNING\.md/)
})

test('one empty setting is enough to stop, and all settings are enough to go on', () => {
  for (const [platform, names] of Object.entries(settings)) {
    const env = Object.fromEntries(names.map(name => [name, 'value']))
    assert.deepEqual(missing(platform, env), [])
    for (const name of names) assert.deepEqual(missing(platform, { ...env, [name]: ' ' }), [name])
  }
  assert.deepEqual(optional.win32, ['AZURE_SIGNER_NAME'])
  assert.equal(settings.win32.includes('AZURE_SIGNER_NAME'), false)
  assert.equal(teamIdOf('ABCDE12345'), 'ABCDE12345')
  assert.throws(() => teamIdOf('short'), /APPLE_TEAM_ID/)
})

test('the workflow passes every setting and the guide explains it', () => {
  const workflow = read('.github/workflows/package.yml'), release = read('.github/workflows/stack-release.yml')
  const tagged = read('.github/workflows/release.yml'), ci = read('.github/workflows/ci.yml')
  const guide = read('docs/CODE_SIGNING.md')
  for (const name of Object.values(settings).flat()) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ (secrets|vars)\\.${name} \\}\\}`))
    assert.ok(guide.includes(`\`${name}\``), name)
  }
  for (const name of optional.win32) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`))
    assert.ok(guide.includes(`\`${name}\``), name)
  }
  for (const name of ['MACOS_CERTIFICATE_P12', 'MACOS_CERTIFICATE_PASSWORD', 'APPLE_API_KEY_P8']) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`))
  }
  for (const name of ['APPLE_API_KEY_ID', 'APPLE_API_ISSUER_ID', 'APPLE_TEAM_ID',
    'AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID',
    'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_CERTIFICATE_PROFILE']) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ vars\\.${name} \\}\\}`))
  }
  for (const name of settings.linux) {
    assert.match(release, new RegExp(`${name}: \\$\\{\\{ (secrets|vars)\\.${name} \\}\\}`))
  }
  assert.match(release, /node scripts\/signing\.js check/)
  assert.match(release, /node scripts\/signing\.js linux out\/release/)
  assert.match(workflow, /MACOS_CERTIFICATE_P12/)
  assert.match(workflow, /notarytool|notarize-mac\.sh/)
  assert.match(workflow, /scripts\/build-mac\.sh/)
  assert.match(read('scripts/build-mac.sh'), /timestamp was expected|timestamp service/)
  assert.match(read('scripts/build-mac.sh'), /max=3/)
  assert.match(read('scripts/notarize-mac.sh'), /xcrun notarytool submit/)
  assert.match(read('scripts/notarize-mac.sh'), /xcrun stapler staple/)
  assert.match(read('scripts/notarize-mac.sh'), /--prepackaged/)
  assert.match(read('scripts/notarize-mac.sh'), /scripts\/build-mac\.sh|build-mac\.sh/)
  assert.match(read('scripts/notarize-mac.sh'), /ditto -x -k/)
  assert.match(read('scripts/notarize-mac.sh'), /find "\$extracted" -maxdepth 2 -name '\*\.app' -type d/)
  assert.match(read('scripts/notarize-mac.sh'), /codesign --verify --deep --strict/)
  assert.match(read('scripts/notarize-mac.sh'), /spctl --assess/)
  assert.match(read('scripts/verify-windows.ps1'), /Get-AuthenticodeSignature/)
  assert.match(read('scripts/verify-windows.ps1'), /Status -ne 'Valid'/)
  assert.match(workflow, /file-digest: SHA256/)
  assert.match(workflow, /timestamp-rfc3161: http:\/\/timestamp\.acs\.microsoft\.com/)
  assert.match(workflow, /timestamp-digest: SHA256/)
  assert.match(workflow, /azure\/login@/)
  assert.match(workflow, /azure\/artifact-signing-action@/)
  assert.doesNotMatch(workflow, /MAC_CERTIFICATE|APPLE_APP_SPECIFIC_PASSWORD/)
  assert.doesNotMatch(workflow, /environment:/)
  assert.doesNotMatch(ci, /environment:/)
  assert.doesNotMatch(tagged, /environment:/)
  assert.match(ci, /default: true/)
  assert.match(ci, /sign: false/)
  assert.match(tagged, /^on:\n  workflow_dispatch:/m)
  assert.match(tagged, /sign: true/)
  assert.match(read('docs/SIGNING.md'), /CODE_SIGNING\.md/)
})
