const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { Store } = require('../src/engine/store')
const { Email, normalize, publicEmail, appEmail, template, presets, mailApps } = require('../src/engine/email')
const { workerSettings, nodeSettings } = require('../src/engine/services')
const { composeFile } = require('../src/engine/compose')
const { workerConfig } = require('../src/engine/cloudflare')
const { hostnames, publicUrls } = require('../src/engine/services')
const { safetySettings } = require('../src/engine/core-safety')
const { grant, tempDir } = require('./helpers')

const code = expected => error => error.code === expected
const secret = name => name + '$ecret'
const gmail = {
  provider: 'gmail', user: 'mail@example.com', password: 'gmail-app-password', from: 'noreply@example.com',
}

test('Gmail, Microsoft 365 and iCloud use their SMTP presets', () => {
  assert.deepEqual(presets.gmail, { host: 'smtp.gmail.com', port: 587, secure: false })
  assert.deepEqual(presets.microsoft, { host: 'smtp.office365.com', port: 587, secure: false })
  assert.deepEqual(presets.icloud, { host: 'smtp.mail.me.com', port: 587, secure: false })
  const saved = normalize(gmail, { target: 'on-premise', domain: 'example.com' })
  assert.equal(saved.host, 'smtp.gmail.com')
  assert.equal(saved.port, 587)
  assert.equal(saved.secure, false)
  const icloud = normalize({ provider: 'icloud', user: 'me@icloud.com', password: 'apple-app-password' },
    { target: 'on-premise', domain: 'example.com' })
  assert.equal(icloud.host, 'smtp.mail.me.com')
  const microsoft = normalize({ provider: 'microsoft', user: 'mail@example.com', password: 'office-password' },
    { target: 'on-premise' })
  assert.equal(microsoft.host, 'smtp.office365.com')
  assert.equal(microsoft.microsoft, 'smtp')
})

test('custom SMTP and Microsoft Graph need their own details', () => {
  const smtp = normalize({
    provider: 'smtp', host: 'smtp.example.net', port: '465', user: 'mail@example.net', password: 'smtp-password',
  }, { domain: 'example.com' })
  assert.equal(smtp.host, 'smtp.example.net')
  assert.equal(smtp.port, 465)
  assert.equal(smtp.secure, true)
  const graph = normalize({
    provider: 'microsoft', microsoft: 'graph', tenant: 'tenant-1', clientId: 'app-1', clientSecret: 'graph-secret',
    from: 'noreply@example.com',
  })
  assert.equal(graph.microsoft, 'graph')
  assert.throws(() => normalize({ provider: 'smtp', host: 'not a host', user: 'a', password: 'b' }), code('emailDetails'))
  assert.throws(() => normalize({ ...gmail, password: '' }), code('emailPassword'))
})

test('public email state and templates never keep passwords or secrets', () => {
  const saved = normalize(gmail, { domain: 'example.com' })
  assert.equal(publicEmail(saved).password, undefined)
  assert.ok(!JSON.stringify(publicEmail(saved)).includes(gmail.password))
  const text = template(saved)
  assert.match(text, /SMTP_HOST=smtp\.gmail\.com/)
  assert.match(text, /smtp\.mail\.me\.com/)
  assert.match(text, /SMTP_PASS=\n/)
  assert.ok(!text.includes(gmail.password))
  const graph = template(normalize({
    provider: 'microsoft', microsoft: 'graph', tenant: 'tenant-1', clientId: 'app-1', clientSecret: 'graph-secret',
    from: 'noreply@example.com',
  }))
  assert.match(graph, /EMAIL_PROVIDER=microsoft-graph/)
  assert.match(graph, /GRAPH_CLIENT_SECRET=\n/)
  assert.ok(!graph.includes('graph-secret'))
})

test('saved email secrets stay out of state.json and the public choice', () => {
  const dir = tempDir()
  const store = new Store(dir)
  const hidden = []
  const email = new Email({ store, hide: value => hidden.push(value) })
  const shown = email.save(gmail, { target: 'on-premise', domain: 'example.com' })
  assert.equal(shown.provider, 'gmail')
  assert.equal(shown.password, undefined)
  assert.equal(store.secrets.emailPassword, gmail.password)
  assert.ok(!fs.readFileSync(store.path('state.json'), 'utf8').includes(gmail.password))
  assert.deepEqual(hidden, [gmail.password])
  assert.equal(email.current.password, gmail.password)
})

test('all six apps receive the Cloudflare email binding or self-hosted account and sender settings', async () => {
  const dir = tempDir()
  const access = await grant(dir)
  const urls = publicUrls(hostnames('example.com'))
  const email = { provider: 'cloudflare', from: 'noreply@example.com', fromName: 'Example', replyTo: 'help@example.com' }
  const cloud = workerSettings({ grant: access, database: 'd1', urls, secret, email })
  const delivery = { ...email, emailSecret: 'cf-email-secret' }
  const node = nodeSettings({ grant: access, urls: publicUrls(null), secret, local: true, email: delivery, accountId: 'account-1' })
  assert.deepEqual(mailApps, ['admin', 'core', 'bots', 'pulse', 'vibe', 'command-center'])
  for (const id of mailApps) {
    const config = workerConfig({
      id, accountId: '0'.repeat(32), variant: { dir: 'd1', main: 'index.js',
        config: { compatibility_date: '2026-05-01', compatibility_flags: [], vars: {}, rules: [] } },
      dir, database: 'd1', databaseId: '0'.repeat(32), vars: cloud[id].vars, sendEmail: cloud[id].sendEmail,
    })
    assert.deepEqual(config.send_email, [{ name: 'EMAIL' }], id)
    assert.equal(config.vars.CLOUDFLARE_EMAIL_API_TOKEN, undefined)
    for (const env of [config.vars, node[id]]) {
      assert.equal(env.EMAIL_PROVIDER, 'cloudflare')
      assert.equal(env.EMAIL_FROM, email.from)
      assert.equal(env.EMAIL_FROM_NAME, email.fromName)
      assert.equal(env.EMAIL_REPLY_TO, email.replyTo)
    }
    assert.equal(node[id].CLOUDFLARE_EMAIL_API_TOKEN, 'cf-email-secret')
    assert.equal(node[id].CLOUDFLARE_ACCOUNT_ID, 'account-1')
  }
  assert.equal(cloud['vibe-heartbeat'].sendEmail, undefined)
})

test('on-premise Gmail writes SMTP settings and keeps the password out of the example file', async () => {
  const dir = tempDir()
  const access = await grant(dir)
  const email = normalize(gmail, { target: 'on-premise', domain: null })
  const file = JSON.parse(composeFile({
    safety: safetySettings(new Store(dir)), grant: access, hosts: null, urls: publicUrls(null), secret, email,
  }).replaceAll('$$', '$'))
  assert.equal(file.services.core.environment.SMTP_HOST, 'smtp.gmail.com')
  assert.equal(file.services.core.environment.SMTP_USERNAME, gmail.user)
  assert.equal(file.services.core.environment.APP_PASSWORD, gmail.password)
  for (const id of ['admin', 'bots', 'pulse']) {
    const env = file.services[id].environment
    assert.equal(env.SMTP_PORT, '465')
    assert.equal(env.SMTP_SECURE, 'true')
    assert.equal(env.SMTP_PASS, gmail.password)
  }
  assert.equal(file.services.vibe.environment.EMAIL_FROM, gmail.from)
  assert.equal(file.services['command-center'].environment.SMTP_PORT, '587')
  assert.equal(file.services['command-center'].environment.SMTP_PASS, gmail.password)
  const mail = appEmail(email)
  assert.equal(mail.secrets.SMTP_PASS, gmail.password)
  assert.equal(mail.vars.SMTP_PASS, undefined)
  assert.ok(!template(email).includes(gmail.password))
})

test('Core gets its own SMTP provider and credential names on both targets', () => {
  for (const target of ['cloudflare', 'on-premise']) {
    for (const provider of ['gmail', 'icloud', 'microsoft', 'smtp']) {
      const email = normalize({ ...gmail, provider, host: 'mail.example.com' })
      const { vars, secrets, sendEmail } = appEmail(email, { id: 'core', target })
      assert.equal(vars.EMAIL_PROVIDER, provider === 'icloud' ? 'apple' : provider)
      const username = provider === 'icloud' ? (target === 'cloudflare' ? 'EMAIL_USERNAME' : 'EMAIL') : 'SMTP_USERNAME'
      assert.equal(vars[username], email.user)
      assert.equal(secrets[provider === 'smtp' ? 'SMTP_PASSWORD' : 'APP_PASSWORD'], email.password)
      assert.ok(!JSON.stringify(vars).includes(email.password))
      assert.equal(sendEmail, false)
    }
  }
})

test('STARTTLS settings do not prevent implicit TLS apps from starting', () => {
  const email = normalize({ ...gmail, provider: 'microsoft' })
  for (const id of ['admin', 'bots', 'pulse']) {
    const { vars, secrets } = appEmail(email, { id, target: 'on-premise' })
    assert.equal(vars.EMAIL_FROM, gmail.from)
    assert.equal(vars.SMTP_HOST, undefined)
    assert.deepEqual(secrets, {})
  }
})
