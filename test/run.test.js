const test = require('node:test')
const assert = require('node:assert/strict')
const { createRunner } = require('../src/engine/run')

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

test('bundled command-line tools start', async () => {
  const run = createRunner()
  assert.match((await run('wrangler', ['--version'])).stdout, /4\.177\.0/)
  assert.match((await run('cf', ['--version'])).stdout, /1\.3\.0/)
})
