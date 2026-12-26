const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { ask, write, strings, whole, constants } = require('../src/blasto-runtime')
const { Stop } = require('../src/engine')

const file = path.join(__dirname, '../generated/blasto/program.wasm')

test('the module can only read its input and write its answer', () => {
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(fs.readFileSync(file)))
  const allowed = ['args_get', 'args_sizes_get', 'environ_get', 'environ_sizes_get', 'clock_time_get', 'fd_write', 'proc_exit']
  for (const { module, name } of imports) {
    assert.equal(module, 'wasi_snapshot_preview1')
    assert.ok(allowed.includes(name), name)
  }
})

test('the module names no file of the computer that built it', () => {
  assert.equal(fs.readFileSync(file, 'latin1').match(/(?<!api)\/home\/|\/Users\/|\/workspace\/|\w\.blasto\b(?!\.dev)/)?.[0], undefined)
})

test('text survives the way into the module and back', () => {
  const name = 'José "ñ" \\ 😀 $& \n\t\u2028'
  assert.equal(write('make.text', { name: '{app}', values: { app: name } }), name)
  assert.equal(write('make.text', { name: '{app}', values: { app: 'x'.repeat(200000) } }).length, 200000)
})

test('an expected problem becomes a Stop error with its details', () => {
  assert.throws(() => ask('text.domain', 'localhost', { domain: 'localhost' }), error =>
    error instanceof Stop && error.code === 'domainInvalid' && error.vars.domain === 'localhost')
})

test('a failure never repeats its input', () => {
  for (const [op, input] of [['make.server', { password: 'top-secret' }], ['make.compose', 'top-secret'], ['nothing', 'top-secret'],
    ['make.server', 'top-secret\0']])
    assert.throws(() => write(op, input), error => !(error instanceof Stop) && !(error.stack + error.cause).includes('top-secret'), op)
})

test('missing values become empty or are left out', () => {
  assert.deepEqual(strings({ a: 1, b: null, c: undefined, d: false }), { a: '1', d: 'false' })
  assert.deepEqual(strings({ a: 1, b: null }, ['a', 'b', 'c']), { a: '1', b: '', c: '' })
  assert.deepEqual([whole('587'), whole(587.5), whole('x')], ['587', 'invalid', 'invalid'])
})

test('the specs name the same choices as the rules', () => {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '../spec/service.blastospec'), 'utf8'))
  const { targets, databases, storages, aiKeyNames, artifacts } = constants()
  assert.deepEqual(spec.targets, targets)
  assert.deepEqual(spec.databases.options, databases)
  assert.equal(spec.databases.default, 'mysql')
  assert.deepEqual(spec.storage.options, storages)
  assert.deepEqual(spec.defaults.storage, { cloudflare: 'r2', 'on-premise': 'local' })
  assert.equal(spec.defaults.email, 'later')
  assert.deepEqual(spec.steps, ['account', 'place', 'install'])
  assert.deepEqual(spec.aiKeys.optionalEnvironment, aiKeyNames)
  assert.deepEqual([...spec.installs].sort(), [...artifacts].sort())
})
