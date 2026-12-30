const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { latest, checksums, checkRelease, checkLinks } = require('../scripts/release-files')
const { checkStack } = require('../scripts/publish-stack')
const { signLinux } = require('../scripts/signing')
const { world, release, releaseKey, ids } = require('./helpers')

const version = '1.2.3'
const packages = Object.values(latest(version))

// The files of a signed run.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'downloads-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home'), dir = path.join(root, 'release')
  fs.mkdirSync(home, { mode: 0o700 })
  fs.mkdirSync(dir)
  const gpg = (...args) => execFileSync('gpg', ['--homedir', home, '--batch', '--pinentry-mode', 'loopback', '--passphrase', 'secret', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  gpg('--quick-gen-key', 'Release test', 'ed25519', 'sign', '1d')
  const env = {
    LINUX_GPG_PRIVATE_KEY: gpg('--armor', '--export-secret-keys'), LINUX_GPG_PASSPHRASE: 'secret',
    LINUX_GPG_FINGERPRINT: gpg('--with-colons', '--list-keys').match(/^fpr:+([0-9A-F]+):/m)[1]
  }
  fs.writeFileSync(path.join(dir, 'blasto-release-key.asc'), gpg('--armor', '--export'))
  for (const name of packages) {
    fs.writeFileSync(path.join(dir, name), name)
    if (/\.(AppImage|deb)$/.test(name)) gpg('--armor', '--detach-sign', path.join(dir, name))
  }
  execFileSync('gpgconf', ['--homedir', home, '--kill', 'all'])
  return { dir, env }
}

const linux = { skip: process.platform !== 'linux' }
test('a release has every package under its fixed name too, and the signed checksums cover all of them', linux, t => {
  const { dir, env } = fixture(t)
  checksums(dir, version, env)
  const sums = fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8')
  for (const [name, source] of Object.entries(latest(version))) {
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), source)
    const [copy, original] = [name, source].map(file => sums.match(new RegExp(`^([0-9a-f]{64})  ${file.replaceAll('.', '\\.')}$`, 'm'))[1])
    assert.equal(copy, original)
    assert.equal(fs.existsSync(path.join(dir, name + '.asc')), /\.(AppImage|deb)$/.test(name))
  }
  checkRelease(dir, version, env)
  // A second run over the same files changes nothing.
  checksums(dir, version, env)
  assert.equal(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'), sums)

  const stable = path.join(dir, 'Blasto-Stack-mac-arm64.dmg')
  fs.writeFileSync(stable, 'rebuilt')
  assert.throws(() => checkRelease(dir, version, env), /Checksum differs for Blasto-Stack-mac-arm64\.dmg/)
  fs.copyFileSync(path.join(dir, latest(version)['Blasto-Stack-mac-arm64.dmg']), stable)
  fs.writeFileSync(path.join(dir, 'extra.exe'), 'extra')
  assert.throws(() => checkRelease(dir, version, env), /do not cover extra\.exe/)
})

test('a release stops on a wrong key, an unsigned or a missing package', linux, t => {
  const { dir, env } = fixture(t)
  checksums(dir, version, env)
  assert.throws(() => checkRelease(dir, version, { LINUX_GPG_FINGERPRINT: 'A'.repeat(40) }), /Unexpected signing key/)
  assert.throws(() => checkRelease(dir, version, {}), /LINUX_GPG_FINGERPRINT/)
  assert.throws(() => checkRelease(dir, '../1.2.3', env), /Enter a version/)
  assert.throws(() => checkRelease(dir, '1.2.4', env), /The release has no/)
  const sums = path.join(dir, 'SHA256SUMS')
  fs.appendFileSync(sums, '0'.repeat(64) + '  extra.exe\n')
  assert.throws(() => checkRelease(dir, version, env))
  const deb = packages.find(name => name.endsWith('.deb'))
  fs.rmSync(path.join(dir, deb + '.asc'))
  assert.throws(() => checksums(dir, version, env))
  fs.rmSync(path.join(dir, deb))
  assert.throws(() => checksums(dir, version, env), error => error.message.includes('The release has no ' + deb))
})

test('stack packages are published only when every installer would accept them', linux, async t => {
  const { env } = fixture(t), { dir: root } = await world()
  const make = async (version, more) => {
    const { packages, ...manifest } = await release(root, version, more)
    const dir = fs.mkdtempSync(path.join(root, 'stack-'))
    for (const id of ids) fs.copyFileSync(packages[id].file, path.join(dir, `blasto-${id}-${version}.tgz`))
    const offered = { ...manifest, packages: Object.fromEntries(ids.map(id => [id, { file: `blasto-${id}-${version}.tgz`, sha256: packages[id].sha256 }])) }
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify(offered))
    signLinux(dir, env)
    return { dir, offered }
  }
  const check = ({ dir }, version, current) => checkStack(dir, version, current, { env, key: releaseKey })
  const first = await make('1.0.0'), second = await make('1.1.0')
  assert.match(check(first, '1.0.0').core, /^ghcr\.io\/blastoinc\/core@sha256:/)
  check(second, '1.1.0', first.offered)
  // Once more after a stop, and never back or with other content.
  check(second, '1.1.0', second.offered)
  assert.throws(() => check(first, '1.0.0', second.offered), { code: 'releaseOlder' })
  const rebuilt = await make('1.1.0', { change: id => id === 'core' ? { observability: { enabled: true } } : {} })
  assert.throws(() => check(rebuilt, '1.1.0', second.offered), /already published with other files/)
  assert.throws(() => check(second, '1.2.0'), /has the version 1\.1\.0/)
  assert.throws(() => checkStack(second.dir, '1.1.0', undefined, { env }), { code: 'releaseUnsigned' })
  assert.throws(() => checkStack(second.dir, '1.1.0', undefined, { env: { LINUX_GPG_FINGERPRINT: 'A'.repeat(40) }, key: releaseKey }), /Unexpected signing key/)

  const file = path.join(second.dir, 'blasto-vibe-1.1.0.tgz')
  fs.appendFileSync(file, 'more')
  assert.throws(() => check(second, '1.1.0'), /Checksum differs/)
  // New checksums do not help, because the signed manifest names the old hash.
  signLinux(second.dir, env)
  assert.throws(() => check(second, '1.1.0'), /another blasto-vibe-1\.1\.0\.tgz/)
  delete first.offered.signed
  fs.writeFileSync(path.join(first.dir, 'release.json'), JSON.stringify(first.offered))
  assert.throws(() => check(first, '1.0.0'), { code: 'releaseUnsigned' })
})

test('the public links must serve the published files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'links-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const name of [...Object.keys(latest(version)), 'SHA256SUMS', 'SHA256SUMS.asc']) fs.writeFileSync(path.join(dir, name), name)
  const asked = []
  const answer = (url, extra = 0) => {
    asked.push(url)
    const name = path.posix.basename(url)
    return new Response(null, { headers: { 'content-length': String(name.length + extra) } })
  }
  await checkLinks(dir, version, async url => answer(url))
  assert.equal(asked[0], 'https://github.com/blastoinc/stack-installer/releases/latest/download/Blasto-Stack-mac-arm64.dmg')
  assert.equal(asked.length, packages.length + 2)
  await assert.rejects(checkLinks(dir, version, async url => answer(url, 1)), /does not serve/)
  await assert.rejects(checkLinks(dir, version, async () => { throw Error('ENOTFOUND') }), /does not answer/)
})

test('the public names match the spec and only a started workflow drafts or publishes', () => {
  const { downloads } = JSON.parse(fs.readFileSync('spec/service.blastospec', 'utf8')).distribution
  assert.equal(downloads.address, 'https://github.com/blastoinc/stack-installer/releases/latest/download/')
  assert.deepEqual(downloads.latest, Object.keys(latest(version)))
  const builder = fs.readFileSync('electron-builder.yml', 'utf8')
  assert.doesNotMatch(builder, /^publish:/m)
  const read = name => fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8').replace(/\r/g, '')
  for (const name of ['draft-release', 'publish-app', 'stack-release', 'publish-stack']) {
    const workflow = read(name)
    assert.match(workflow, /^on:\n  workflow_dispatch:\n/m)
    assert.doesNotMatch(workflow, /^  (push|pull_request|schedule|workflow_run):/m)
  }
  for (const name of ['draft-release', 'publish-app', 'publish-stack']) assert.match(read(name), /refs\/heads\/main/)
  // The installer app is the latest release. The stack packages never take that place.
  assert.match(read('publish-app'), /release-files\.js check[\s\S]*gh release edit "v\$VERSION".* --latest\n[\s\S]*release-files\.js links/)
  for (const name of ['stack-release', 'publish-stack']) {
    const commands = read(name).replace(/\\\n\s*/g, '').split('\n').filter(line => /gh release (create|edit)/.test(line))
    assert.ok(commands.length)
    for (const line of commands) assert.match(line, /--prerelease --latest=false/)
  }
  assert.match(read('stack-release'), /gh release create "stack-v\$VERSION" .*--draft/)
  assert.match(read('publish-stack'), /publish-stack\.js release[\s\S]*docker manifest inspect[\s\S]*gh release edit[\s\S]*gh release upload stack release\/release\.json/)
  const { manifestUrl } = require('../src/blasto-runtime').constants()
  assert.equal(manifestUrl, 'https://github.com/blastoinc/stack-installer/releases/download/stack/release.json')
  for (const name of fs.readdirSync('.github/workflows')) assert.doesNotMatch(read(name.replace('.yml', '')), /R2_|AWS_|cloudflarestorage/)
})
