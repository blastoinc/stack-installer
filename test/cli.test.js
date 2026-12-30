const test = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { main } = require('../src/cli')
const { DemoInstaller } = require('../src/engine/demo')
const { world } = require('./helpers')

const owner = 'owner@example.com'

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
  const { code, text, answers } = await cli([], { answers: [owner, '', '', '', '', 'y', 'y'] })
  assert.equal(code, 0)
  assert.deepEqual(answers, [])
  assert.match(text, /MySQL with Hyperdrive/)
  assert.match(text, /Cloudflare R2/)
  assert.match(text, /Set up later/)
  assert.doesNotMatch(text, /Where should Blasto keep its data/)
  assert.match(text, /Blasto is ready/)
  assert.match(text, /Cloudflare is also connected in Blasto Core/)
  assert.match(text, /https:\/\/core\.example\.com/)
  assert.match(text, /https:\/\/command\.example\.com\n/)
  assert.match(text, /Check every app/)
  assert.doesNotMatch(text, /without your own domain/)
  assert.match(text, /blasto-node worker --control-plane/)
})

test('guided on-premise install asks for nothing but the domain', async () => {
  const { code, text } = await cli([], { answers: [owner, '2', '2', 'https://www.example.org', '', 'y'] })
  assert.equal(code, 0)
  assert.match(text, /https:\/\/bots\.example\.org/)
  assert.doesNotMatch(text, /admin/i)
  assert.match(text, /https:\/\/command\.example\.org\n/)
  assert.doesNotMatch(text, /without your own domain/)
})

const own = ['db.example.com', '', 'blasto', 'app', 'p@ss:w0rd']

test('the customer\'s own MySQL server is asked for only when chosen', async () => {
  const { code, text, answers } = await cli([], { answers: [owner, '', '', '', '2', '3', ...own, '', 'y'] })
  assert.equal(code, 0, text)
  assert.deepEqual(answers, [])
  assert.match(text, /3\. Use my own MySQL/)
  assert.match(text, /MySQL at db\.example\.com, port 3306, database blasto/)
  assert.ok(!text.includes('p@ss:w0rd'))
  assert.doesNotMatch((await cli([], { answers: [owner, '', '', '', '', 'y', 'y'] })).text, /Server address/)
})

test('wrong MySQL details can be corrected, and a changed password later too', async () => {
  let accepted = 'p@ss:w0rd'
  const { create } = await world({ mysql: ({ password }) => password !== accepted && { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 } })
  const make = ui => create({ ui: { ...ui, browser() {} } })
  const args = ['--target', 'cloudflare', '--domain', 'example.com', '--database', 'own-mysql', '--yes', '--owner', owner]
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
  const { code, text } = await cli(['--local', '--database', 'own-mysql', '--yes', '--owner', owner])
  assert.equal(code, 2)
  assert.match(text, /needs an answer/)
})

test('options replace the questions', async () => {
  const { code, text } = await cli(['--local', '--database', 'd1', '--yes', '--language', 'es', '--owner', owner])
  assert.equal(code, 0)
  assert.match(text, /Blasto está listo/)
  assert.match(text, /http:\/\/localhost:8765/)
  // Command Center needs a Core with HTTPS.
  assert.match(text, /sin su propio dominio/)
})

test('costs need an answer even with --yes', async () => {
  const { code, text } = await cli(['--target', 'cloudflare', '--domain', 'example.com', '--database', 'mysql', '--yes', '--owner', owner])
  assert.equal(code, 2)
  assert.match(text, /needs an answer/)
})

test('the owner is asked for once, and a wrong address can be corrected', async () => {
  const { create } = await world()
  const make = ui => create({ ui })
  const args = ['--target', 'cloudflare', '--domain', 'example.com', '--database', 'd1', '--yes']
  const first = await cli(args, { create: make, answers: ['me', 'a{b@example.com', ' Owner@Example.com '] })
  assert.equal(first.code, 0, first.text)
  assert.deepEqual(first.answers, [])
  assert.equal(first.text.match(/does not look like an email address/g).length, 2)
  assert.match(first.text, /Owner: owner@example\.com/)
  assert.match(first.text, /Blasto is free/)
  // The repair keeps the owner, whatever somebody passes.
  const again = await cli([...args, '--owner', 'other@example.com'], { create: make })
  assert.equal(again.code, 0, again.text)
  assert.match(again.text, /Email or username: owner@example\.com/)
  const wrong = await cli(['--local', '--yes', '--owner', 'nobody'])
  assert.equal(wrong.code, 1)
  assert.match(wrong.text, /does not look like an email address/)
  const missing = await cli(['--local', '--yes'])
  assert.equal(missing.code, 2)
})

test('wrong options and expected problems return clear messages', async () => {
  for (const args of [['--database', 'oracle'], ['--storage', 'disk'], ['--email', 'outlook'], ['--nope'], ['remove'], ['--local', '--domain', 'example.com']])
    assert.equal((await cli(args)).code, 2)
  const { code, text } = await cli(['--target', 'cloudflare', '--domain', 'nope', '--database', 'd1', '--yes', '--owner', owner])
  assert.equal(code, 1)
  assert.match(text, /does not look like a domain/)
})

test('Gmail details stay hidden and the install can use them', async () => {
  const { code, text, answers } = await cli(['--local', '--database', 'd1', '--email', 'gmail'], {
    answers: [owner, 'mail@example.com', 'gmail-app-password', '', '', 'y'],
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
    create: ui => create({ ui }), answers: [owner, 'from@example.com', 'sending-secret', '', 'y'],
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
  const args = ['--target', 'cloudflare', '--domain', 'example.com', '--database', 'd1', '--yes', '--owner', owner]
  const first = await cli(args, { create: make })
  assert.equal(first.code, 0, first.text)
  const password = first.text.match(/Password: (\S+)/)[1]
  const shown = await cli(['show'], { create: make })
  assert.ok(shown.text.includes(password))
})

test('update and undo explain themselves and need a yes', async () => {
  assert.deepEqual([(await cli(['update'])).code, (await cli(['undo'])).code], [1, 1])
  assert.equal((await cli(['show', '--check'])).code, 2)
  let demo
  const make = ui => {
    const next = new DemoInstaller({ ui, speed: 0 })
    return demo = Object.assign(next, demo ? { result: demo.result, previous: demo.previous } : { result: { version: '1.0.0', target: 'on-premise' } })
  }
  const run = (args, answers) => cli(args, { create: make, answers })
  assert.match((await run(['update', '--check'])).text, /Blasto 1\.0\.0 is installed\.\nBlasto 1\.1\.0 is ready to install\.\n$/)
  assert.equal((await run(['update'], ['n'])).code, 1)
  assert.equal(demo.result.version, '1.0.0')
  const { code, text } = await run(['update'], ['y'])
  assert.equal(code, 0)
  assert.match(text, /not available for a few minutes/)
  assert.match(text, /Make a backup/)
  assert.match(text, /go back to version 1\.0\.0/)
  assert.match((await run(['update', '--yes'])).text, /newest version/)
  assert.match((await run(['undo', '--yes'])).text, /later changes are lost[\s\S]*Blasto 1\.0\.0 is back/)
  assert.equal((await run(['undo'])).code, 1)
  assert.match((await run(['agent', 'on'])).text, /can start updates on this computer/)
  assert.match((await run(['agent', 'off'])).text, /You can let the System page/)
  assert.equal((await cli(['agent', 'maybe'])).code, 2)
  assert.equal((await cli(['show', 'on'])).code, 2)
})
