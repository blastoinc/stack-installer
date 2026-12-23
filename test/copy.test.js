const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { catalogs, explain, translator } = require('../src/shared/i18n')

const root = path.join(__dirname, '../src')
const read = dir => fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.js'))
  .map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n')
const placeholders = text => (text.match(/\{\w+\}/g) ?? []).sort()

test('both languages have the same keys and placeholders', () => {
  assert.deepEqual(Object.keys(catalogs.es), Object.keys(catalogs.en))
  for (const [key, text] of Object.entries(catalogs.en)) {
    assert.ok(catalogs.es[key], key)
    assert.deepEqual(placeholders(catalogs.es[key]), placeholders(text), key)
  }
})

test('every error and text used in the code is translated', () => {
  for (const [, code] of read(path.join(root, 'engine')).matchAll(/new Stop\('(\w+)'/g))
    assert.ok(catalogs.en['error.' + code], 'error.' + code)
  const surfaces = read(path.join(root, 'cli')) + read(path.join(root, 'gui'))
  for (const [, key] of surfaces.matchAll(/(?:\bt|text|heading|button)\('([\w.-]+\.[\w-]+)'/g))
    assert.ok(catalogs.en[key], key)
})

test('no text asks for a key, token or connection string', () => {
  for (const [key, text] of Object.entries(catalogs.en))
    assert.doesNotMatch(text, /\b(paste|api key|token|connection string|database id|license key)\b/i, key)
})

test('unexpected errors never show internals', () => {
  assert.equal(explain(translator('en'), Error('secret detail')), catalogs.en['error.unexpected'])
})
