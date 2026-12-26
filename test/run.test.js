const test = require('node:test')
const assert = require('node:assert/strict')
const { createRunner, toolEnv } = require('../src/engine/run')
const { Stop } = require('../src/engine/stop')

test('command-line tools do not inherit AI provider keys', () => {
  for (const name of ['XAI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
    const original = process.env[name]
    try {
      process.env[name] = 'tool-must-not-receive'
      assert.equal(toolEnv()[name], undefined)
    } finally {
      if (original === undefined) delete process.env[name]
      else process.env[name] = original
    }
  }
})

test('tools get their input privately and the log is redacted', async () => {
  const lines = []
  const run = createRunner({ log: text => lines.push(text), redact: text => text.replaceAll('hunter22', '[hidden]') })
  process.env.CLOUDFLARE_API_TOKEN = 'other-account'
  const { stdout } = await run(process.execPath, ['-e',
    'process.stdin.on("data", data => process.stdout.write(data + ":" + process.env.CLOUDFLARE_API_TOKEN))'], { input: 'hunter22' })
  delete process.env.CLOUDFLARE_API_TOKEN
  assert.equal(stdout, 'hunter22:undefined')
  await assert.rejects(run(process.execPath, ['-e', 'console.error("hunter22"); process.exit(3)']), error => error.code === 'toolFailed')
  assert.ok(lines.includes('[hidden]'))
  assert.ok(!lines.join().includes('hunter22'))
  await assert.rejects(run('blasto-no-such-tool', []), error => error.code === 'toolMissing')
})

test('a reader that gives up ends the tool and the call, not the program', async () => {
  const run = createRunner()
  const started = Date.now()
  await assert.rejects(run(process.execPath, ['-e', 'console.log("sign in"); setTimeout(() => {}, 30000)'],
    { onOutput() { throw new Stop('agentSignIn') } }), error => error.code === 'agentSignIn')
  assert.ok(Date.now() - started < 20000)
})

test('bundled command-line tools start', async () => {
  const run = createRunner()
  assert.match((await run('wrangler', ['--version'])).stdout, /4\.177\.0/)
  assert.match((await run('cf', ['--version'])).stdout, /1\.3\.0/)
})
