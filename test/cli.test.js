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
  const { code, text, answers } = await cli([], { answers: ['', '', '', '', '', '', 'y', 'y'] })
  assert.equal(code, 0)
  assert.deepEqual(answers, [])
  assert.match(text, /MySQL with Hyperdrive \(Recommended\)/)
  assert.match(text, /Local disk \(Recommended\)/)
  assert.match(text, /Blasto is ready/)
  assert.match(text, /https:\/\/core\.example\.com/)
  assert.match(text, /https:\/\/command\.example\.com\n/)
  assert.match(text, /Check every app/)
  assert.doesNotMatch(text, /without your own domain/)
  assert.match(text, /blasto-node worker --control-plane/)
})

test('guided on-premise install asks for nothing but the domain', async () => {
  const { code, text } = await cli([], { answers: ['2', '2', 'https://www.example.org', '1', '', '', '', 'y'] })
  assert.equal(code, 0)
  assert.match(text, /https:\/\/admin\.example\.org/)
  assert.match(text, /https:\/\/command\.example\.org\n/)
  assert.doesNotMatch(text, /without your own domain/)
})

const own = ['db.example.com', '', 'blasto', 'app', 'p@ss:w0rd']

test('the customer\'s own MySQL server is asked for only when chosen', async () => {
  const { code, text, answers } = await cli([], { answers: ['1', '1', '3', ...own, '', '', '', 'y'] })
  assert.equal(code, 0, text)
  assert.deepEqual(answers, [])
  assert.match(text, /3\. Use my own MySQL/)
  assert.match(text, /MySQL at db\.example\.com, port 3306, database blasto/)
  assert.ok(!text.includes('p@ss:w0rd'))
  assert.doesNotMatch((await cli([], { answers: ['', '', '', '', '', '', 'y', 'y'] })).text, /Server address/)
})

test('wrong MySQL details can be corrected, and a changed password later too', async () => {
  let accepted = 'p@ss:w0rd'
  const { create } = await world({ mysql: ({ password }) => password !== accepted && { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 } })
  const make = ui => create({ ui: { ...ui, browser() {} } })
  const args = ['--target', 'cloudflare', '--domain', 'example.com', '--database', 'own-mysql', '--yes']
  const first = await cli(args, { create: make, answers: [...own.slice(0, 4), 'wrong', '', '', '', '', accepted] })
  assert.equal(first.code, 0, first.text)
  assert.match(first.text, /did not accept the username or password/)
  assert.equal((await cli(args, { create: make })).code, 0)
  accepted = 'changed later'
  const later = await cli(args, { create: make, answers: ['', accepted] })
  assert.equal(later.code, 0, later.text)
  assert.deepEqual(later.answers, [])
})

test('the MySQL password needs a terminal', async () => {
  const { code, text } = await cli(['--local', '--database', 'own-mysql', '--yes'])
  assert.equal(code, 2)
  assert.match(text, /needs an answer/)
})

test('options replace the questions', async () => {
  const { code, text } = await cli(['--local', '--database', 'd1', '--yes', '--language', 'es'])
  assert.equal(code, 0)
  assert.match(text, /Blasto está listo/)
  assert.match(text, /http:\/\/localhost:8765/)
  // Command Center needs a Core with HTTPS.
  assert.match(text, /sin su propio dominio/)
})

test('Blasto Free on one computer does not mention Command Center', async () => {
  const { create } = await world({ plan: 'free', products: ['core', 'vibe'] })
  const { code, text } = await cli(['--local', '--database', 'mysql', '--yes'], {
    create: ui => create({ ui: { ...ui, browser() {} } }),
  })
  assert.equal(code, 0, text)
  assert.match(text, /http:\/\/localhost:8765/)
  assert.match(text, /http:\/\/localhost:8085/)
  assert.doesNotMatch(text, /without your own domain/)
})

test('costs need an answer even with --yes', async () => {
  const { code, text } = await cli(['--target', 'cloudflare', '--domain', 'example.com', '--database', 'mysql', '--yes'])
  assert.equal(code, 2)
  assert.match(text, /needs an answer/)
})

test('wrong options and expected problems return clear messages', async () => {
  for (const args of [['--database', 'oracle'], ['--storage', 'disk'], ['--email', 'outlook'], ['--nope'], ['remove'], ['--local', '--domain', 'example.com']])
    assert.equal((await cli(args)).code, 2)
  const { code, text } = await cli(['--target', 'cloudflare', '--domain', 'nope', '--database', 'd1', '--yes'])
  assert.equal(code, 1)
  assert.match(text, /does not look like a domain/)
})

test('Gmail details stay hidden and the install can use them', async () => {
  const { code, text, answers } = await cli(['--local', '--database', 'd1', '--email', 'gmail'], {
    answers: ['', '', 'mail@example.com', 'gmail-app-password', '', 'y'],
  })
  assert.equal(code, 0, text)
  assert.deepEqual(answers, [])
  assert.match(text, /Email delivery/)
  assert.match(text, /Gmail/)
  assert.ok(!text.includes('gmail-app-password'))
})

test('self-hosted Cloudflare email uses the signed-in account and hides the sending secret', async () => {
  const { create, commands } = await world()
  const { code, text, answers } = await cli(['--local', '--database', 'mysql', '--email', 'cloudflare'], {
    create: ui => create({ ui }), answers: ['', '', 'from@example.com', 'sending-secret', 'y'],
  })
  assert.equal(code, 0, text)
  assert.deepEqual(answers, [])
  assert.ok(!text.includes('sending-secret'))
  assert.equal(commands.filter(({ name, args }) => name === 'wrangler' && args[0] === 'whoami').length, 1)
  assert.ok(!commands.some(({ args }) => args.join(' ').includes('sending-secret')))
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
