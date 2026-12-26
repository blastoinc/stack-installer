const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { catalogs, explain, translator, databaseKey, taskName } = require('../src/shared/i18n')
const { Installer, Stop, targets, databases, storages, emailProviders } = require('../src/engine')
const { storageKey } = require('../src/shared/i18n')
const { signInProblems, cloudflareProblems } = require('../src/engine/mysql')
const { constants } = require('../src/blasto-runtime')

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
  const blasto = path.join(root, '../blasto')
  const rules = fs.readdirSync(blasto).map(name => fs.readFileSync(path.join(blasto, name), 'utf8')).join('\n')
  assert.match(rules, /stop\("domainInvalid"\)/)
  for (const [, code] of [...read(path.join(root, 'engine')).matchAll(/new Stop\('(\w+)'/g), ...rules.matchAll(/\bstop\("(\w+)"\)/g)])
    assert.ok(catalogs.en['error.' + code], 'error.' + code)
  const surfaces = read(path.join(root, 'cli')) + read(path.join(root, 'gui'))
  for (const [, key] of surfaces.matchAll(/(?:\bt|text|heading|button)\('([\w.-]+\.[\w-]+)'/g))
    assert.ok(catalogs.en[key], key)
  for (const key of ['theme.system', 'theme.light', 'theme.dark', 'status.queued', 'status.active', 'status.done'])
    assert.ok(catalogs.en[key], key)
})

test('every answer from a customer\'s MySQL server and from the account server is translated', () => {
  for (const code of [...Object.values(signInProblems), ...Object.values(cloudflareProblems), ...constants().accountProblems])
    assert.ok(catalogs.en['error.' + code], 'error.' + code)
  for (const target of targets) for (const database of databases) for (const suffix of ['', 'Hint'])
    assert.ok(catalogs.en[databaseKey(target, database) + suffix])
  for (const storage of storages) for (const suffix of ['', 'Hint'])
    assert.ok(catalogs.en[storageKey(storage) + suffix])
  for (const mode of ['verified', 'encrypted', 'plain']) assert.ok(catalogs.en['mysql.' + mode])
  for (const provider of emailProviders) {
    assert.ok(catalogs.en['email.' + provider], provider)
    assert.ok(catalogs.en['email.' + provider + 'Hint'], provider)
  }
})

test('every install step and app has a name', () => {
  for (const language of ['en', 'es']) {
    const t = translator(language)
    for (const target of targets) for (const id of [...Installer.prototype.steps(target), 'backup', 'restore']) assert.doesNotMatch(taskName(t, id), /^task\./, id)
    assert.match(explain(t, new Stop('verifyFailed', { app: 'vibe' })), /^Blasto Vibe /)
    assert.match(explain(t, new Stop('databaseIncomplete', { app: 'website' })), / Blasto /)
  }
})

test('no text asks for a key, token or connection string', () => {
  for (const [key, text] of Object.entries(catalogs.en))
    assert.doesNotMatch(text, /\b(paste|api key|token|connection string|database id|license key)\b/i, key)
})

test('unexpected errors never show internals', () => {
  assert.equal(explain(translator('en'), Error('secret detail')), catalogs.en['error.unexpected'])
})
