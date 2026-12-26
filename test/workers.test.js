// Runs the companion Worker with the web APIs of Node.
const test = require('node:test')
const assert = require('node:assert/strict')

test('the scheduled Worker sends one heartbeat per service and reports a refusal', async t => {
  const { default: worker } = await import('../src/engine/workers/vibe-heartbeat.mjs')
  const sent = []
  let status = 200
  t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
    sent.push([url, headers.Authorization, JSON.parse(body).service])
    return new Response(null, { status })
  })
  const tokens = { VIBE_URL: 'https://vibe.example.com', VIBE_WORKER_TOKEN: 'one', VIBE_CORE_TOKEN: 'two', VIBE_BOTS_TOKEN: 'three' }
  await worker.scheduled({}, tokens)
  const url = 'https://vibe.example.com/api/setup/heartbeat'
  assert.deepEqual(sent, [[url, 'Bearer one', 'worker'], [url, 'Bearer two', 'core'], [url, 'Bearer three', 'bots']])
  status = 403
  await assert.rejects(worker.scheduled({}, tokens), /403 for worker/)
})

test('the scheduled Worker skips a service that has no token', async t => {
  const { default: worker } = await import('../src/engine/workers/vibe-heartbeat.mjs')
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    sent.push(JSON.parse(body).service)
    return new Response(null)
  })
  await worker.scheduled({}, { VIBE_URL: 'https://vibe.example.com', VIBE_WORKER_TOKEN: 'one', VIBE_CORE_TOKEN: 'two' })
  assert.deepEqual(sent, ['worker', 'core'])
})

test('the scheduled Worker reaches Vibe through its service binding', async t => {
  const { default: worker } = await import('../src/engine/workers/vibe-heartbeat.mjs')
  const publicFetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }))
  const VIBE = {
    sent: [],
    async fetch(url, { headers, body }) {
      this.sent.push([url, headers.Authorization, JSON.parse(body).service])
      return new Response(null)
    },
  }
  await worker.scheduled({}, { VIBE, VIBE_URL: 'https://vibe.example.com', VIBE_WORKER_TOKEN: 'one', VIBE_CORE_TOKEN: 'two', VIBE_BOTS_TOKEN: 'three' })
  const url = 'https://vibe.example.com/api/setup/heartbeat'
  assert.deepEqual(VIBE.sent, [[url, 'Bearer one', 'worker'], [url, 'Bearer two', 'core'], [url, 'Bearer three', 'bots']])
  assert.equal(publicFetch.mock.callCount(), 0)
})
