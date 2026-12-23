const test = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { main } = require('../src/cli')
const { DemoInstaller } = require('../src/engine/demo')
const { world } = require('./helpers')

async function cli(args, { answers, create = ui => new DemoInstaller({ ui, speed: 0 }) } = {}) {
  const input = new PassThrough(), output = new PassThrough()
  let text = ''
  if (answers) input.isTTY = true
  output.on('data', data => {
    text += data
    if (answers?.length && /(:|\(y\/n\)) $/.test(text)) {
      const answer = answers.shift()
      setImmediate(() => input.write(answer + '\n'))
    }
  })
  const code = await main(args, { input, output, env: { LANG: 'en_US.UTF-8' }, open() {}, create })
  return { code, text, answers }
}

test('guided install with default answers uses Cloudflare and MySQL', async () => {
  const { code, text, answers } = await cli([], { answers: ['', '', '', 'y', 'y'] })
  assert.equal(code, 0)
  assert.deepEqual(answers, [])
  assert.match(text, /MySQL with Hyperdrive \(Recommended\)/)
  assert.match(text, /Blasto is ready/)
  assert.match(text, /https:\/\/core\.example\.com/)
  assert.match(text, /blasto-node worker --control-plane/)
})

test('guided on-premise install asks for nothing but the domain', async () => {
  const { code, text } = await cli([], { answers: ['2', '2', 'https://www.example.org', '1', 'y'] })
  assert.equal(code, 0)
  assert.match(text, /https:\/\/admin\.example\.org/)
})

test('options replace the questions', async () => {
  const { code, text } = await cli(['--local', '--database', 'd1', '--yes', '--language', 'es'])
  assert.equal(code, 0)
  assert.match(text, /Blasto está listo/)
  assert.match(text, /http:\/\/localhost:8765/)
})

test('costs need an answer even with --yes', async () => {
  const { code, text } = await cli(['--target', 'cloudflare', '--domain', 'example.com', '--database', 'mysql', '--yes'])
  assert.equal(code, 2)
  assert.match(text, /needs an answer/)
})

test('wrong options and expected problems return clear messages', async () => {
  for (const args of [['--database', 'oracle'], ['--nope'], ['remove'], ['--local', '--domain', 'example.com']])
    assert.equal((await cli(args)).code, 2)
  const { code, text } = await cli(['--target', 'cloudflare', '--domain', 'nope', '--database', 'd1', '--yes'])
  assert.equal(code, 1)
  assert.match(text, /does not look like a domain/)
})

test('the real engine runs through the CLI and show repeats the sign-in', async () => {
  const { create } = await world()
  const make = ui => create({ ui })
  const args = ['--target', 'cloudflare', '--domain', 'example.com', '--database', 'd1', '--yes']
  const first = await cli(args, { create: make })
  assert.equal(first.code, 0, first.text)
  const password = first.text.match(/Password: (\S+)/)[1]
  const shown = await cli(['show'], { create: make })
  assert.ok(shown.text.includes(password))
})
