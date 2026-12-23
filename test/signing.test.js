const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { settings, missing } = require('../scripts/signing')

const root = path.join(__dirname, '..')
const read = name => fs.readFileSync(path.join(root, name), 'utf8')

test('a signed build without its settings stops and names them', () => {
  const env = { ...process.env }
  for (const name of Object.values(settings).flat()) delete env[name]
  const { status, stderr } = spawnSync(process.execPath, [path.join(root, 'scripts/signing.js'), 'check'], { env, encoding: 'utf8' })
  assert.equal(status, 1)
  for (const name of settings[process.platform]) assert.ok(stderr.includes(name), name)
})

test('one empty setting is enough to stop, and all settings are enough to go on', () => {
  for (const [platform, names] of Object.entries(settings)) {
    const env = Object.fromEntries(names.map(name => [name, 'value']))
    assert.deepEqual(missing(platform, env), [])
    for (const name of names) assert.deepEqual(missing(platform, { ...env, [name]: ' ' }), [name])
  }
})

test('the workflow passes every setting and the guide explains it', () => {
  const workflow = read('.github/workflows/package.yml'), guide = read('docs/SIGNING.md')
  for (const name of Object.values(settings).flat()) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ (secrets|vars)\\.${name} \\}\\}`))
    assert.ok(guide.includes(`\`${name}\``), name)
  }
})
