const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const tar = require('tar')
const { tempDir } = require('./helpers')
const { verifyAsar, verifyFolder, verifyTarball } = require('../scripts/verify-compiled')

const root = path.join(__dirname, '..')
const app = { 'dist-app/main.js': '1', 'dist-app/preload.js': '1', 'dist-app/cli.js': '1', 'dist-app/renderer/index.html': '1',
  'dist-app/workers/vibe-heartbeat.mjs': '1', 'dist-app/workers/file-server.mjs': '1', 'generated/blasto/program.wasm': '1' }

function asar(files) {
  const header = { files: {} }
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const parts = name.split('/'), last = parts.pop()
    let dir = header
    for (const part of parts) dir = dir.files[part] ??= { files: {} }
    dir.files[last] = { size: Buffer.byteLength(text), offset: String(offset) }
    offset += Buffer.byteLength(text)
  }
  const json = Buffer.from(JSON.stringify(header))
  const padded = Math.ceil(json.length / 4) * 4
  const sizes = Buffer.alloc(16);
  [4, padded + 8, padded + 4, json.length].forEach((size, index) => sizes.writeUInt32LE(size, index * 4))
  const file = path.join(tempDir(), 'app.asar')
  fs.writeFileSync(file, Buffer.concat([sizes, json, Buffer.alloc(padded - json.length), Buffer.from(Object.values(files).join(''))]))
  return file
}

async function tarball(files) {
  const dir = tempDir(), file = path.join(tempDir(), 'app.tgz')
  for (const [name, text] of Object.entries({ 'blasto-package.json': '{}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  await tar.c({ gzip: true, file, cwd: dir }, fs.readdirSync(dir))
  return file
}

test('the bundled command line runs and the bundled window finds its files', () => {
  execFileSync(process.execPath, [path.join(root, 'scripts/bundle-app.js')], { stdio: 'inherit' })
  const run = (...args) => execFileSync(process.execPath, [path.join(root, 'dist-app/cli.js'), ...args], { encoding: 'utf8' })
  assert.equal(run('--version').trim(), require('../package.json').version)
  assert.match(run('--demo', '--yes', '--language', 'en', '--local', '--database', 'd1', '--owner', 'owner@example.com'), /Blasto is ready/)
  const dir = path.join(root, 'dist-app/renderer')
  for (const name of ['index.html', 'styles.css']) {
    const files = [...fs.readFileSync(path.join(dir, name), 'utf8').matchAll(/(?:src=|href=|url\()"?([^")\s>]+)/g)].map(match => match[1])
    assert.ok(files.length, name)
    for (const file of files) assert.ok(fs.existsSync(path.join(dir, file)), file)
  }
  // The real output passes the check of the packages, the source of the same Workers does not.
  const source = path.join(root, 'src/engine/workers'), names = fs.readdirSync(source)
  const workers = from => Object.fromEntries(names.map(name => ['dist-app/workers/' + name, fs.readFileSync(path.join(from, name), 'utf8')]))
  assert.deepEqual(fs.readdirSync(path.join(root, 'dist-app/workers')), names)
  verifyAsar(asar({ ...app, ...workers(path.join(root, 'dist-app/workers')) }))
  for (const [name, text] of Object.entries(workers(source)))
    assert.throws(() => verifyAsar(asar({ ...app, [name]: text })), error => error.message.includes(name + ' is not minified'))
})

test('an app with only compiled output passes', () => {
  const file = asar({ ...app, 'node_modules/wrangler/bin/wrangler.js': '1', 'node_modules/wrangler/templates/common.ts': '1',
    'dist-app/other.js': 'x="//# sourceMappingURL="+y' })
  verifyAsar(file)
  verifyFolder(path.dirname(file))
  assert.throws(() => verifyFolder(tempDir()), /No app\.asar/)
})

test('raw source, maps and tests in the app are found', () => {
  for (const name of ['src/a.js', 'bin/a.js', 'test/a.js', 'spec/a.blastospec', 'scripts/a.js', 'dist-app/main.js.map', 'dist-app/a.ts',
    'dist-app/a.tsx', 'a.py', 'blasto/main.blasto', 'generated/blasto/main.blasto', 'node_modules/tar/src/a.ts', 'node_modules/tar/a.js.map'])
    assert.throws(() => verifyAsar(asar({ ...app, [name]: '1' })), error => error.message.includes(name), name)
  assert.throws(() => verifyAsar(asar({ ...app, 'dist-app/cli.js': '1\n//# sourceMappingURL=cli.js.map' })), /cli\.js refers/)
  assert.throws(() => verifyAsar(asar({ 'package.json': '{}' })), /main\.js is missing/)
  const worker = 'dist-app/workers/vibe-heartbeat.mjs', { [worker]: removed, ...without } = app
  assert.throws(() => verifyAsar(asar(without)), /vibe-heartbeat\.mjs is missing/)
  const files = 'dist-app/workers/file-server.mjs', { [files]: gone, ...missing } = app
  assert.throws(() => verifyAsar(asar(missing)), /file-server\.mjs is missing/)
  const rules = 'generated/blasto/program.wasm', { [rules]: absent, ...ruleless } = app
  assert.throws(() => verifyAsar(asar(ruleless)), /program\.wasm is missing/)
  assert.throws(() => verifyAsar(asar({ ...app, [worker]: '1\n//# sourceMappingURL=a.mjs.map' })), /vibe-heartbeat\.mjs refers/)
})

test('raw source, maps and tests in a stack package are found', async () => {
  await verifyTarball(await tarball({ 'd1/index.js': '1', 'assets/app.css': 'a{}' }))
  for (const name of ['d1/index.js.map', 'd1/a.ts', 'assets/a.tsx', 'a.py', 'main.blasto', 'assets/test/a.js', 'spec/a.blastospec'])
    await assert.rejects(tarball({ [name]: '1' }).then(verifyTarball), error => error.message.includes(name), name)
  await assert.rejects(tarball({ 'assets/app.css': 'a{}\n/*# sourceMappingURL=app.css.map */' }).then(verifyTarball), /app\.css refers/)
})
