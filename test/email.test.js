const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { Store } = require('../src/engine/store')
const { Email, normalize, publicEmail, appEmail, template, presets } = require('../src/engine/email')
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

test('Cloudflare Email Sending adds the EMAIL binding and on-premise keeps the sending secret private', async () => {
  const dir = tempDir()
  const access = await grant(dir)
  const urls = publicUrls(hostnames('example.com'))
  const cloud = workerSettings({
    grant: access, database: 'd1', urls, secret, email: { provider: 'cloudflare', from: 'noreply@example.com',
      fromName: 'Blasto', replyTo: 'noreply@example.com' }, target: 'cloudflare',
  })
  assert.equal(cloud.core.sendEmail, true)
  assert.equal(cloud.admin.vars.EMAIL_PROVIDER, 'cloudflare')
  assert.equal(cloud.core.secrets.SMTP_PASS, undefined)
  const config = workerConfig({
    id: 'core', accountId: '0'.repeat(32), variant: { dir: 'd1', main: 'index.js',
      config: { compatibility_date: '2026-05-01', compatibility_flags: [], vars: {}, rules: [] } },
    dir, database: 'd1', databaseId: '0'.repeat(32), vars: cloud.core.vars, sendEmail: cloud.core.sendEmail,
  })
  assert.deepEqual(config.send_email, [{ name: 'EMAIL' }])

  const delivery = { provider: 'cloudflare', from: 'noreply@example.com', fromName: 'Blasto',
    replyTo: 'noreply@example.com', emailSecret: 'cf-email-secret' }
  const node = nodeSettings({ grant: access, urls: publicUrls(null), secret, local: true, email: delivery, accountId: 'account-1' })
  assert.equal(node.core.EMAIL_PROVIDER, 'cloudflare')
  assert.equal(node.core.CLOUDFLARE_EMAIL_API_TOKEN, 'cf-email-secret')
  assert.equal(node.core.CLOUDFLARE_ACCOUNT_ID, 'account-1')
})

test('on-premise Gmail writes SMTP settings and keeps the password out of the example file', async () => {
  const dir = tempDir()
  const access = await grant(dir)
  const email = normalize(gmail, { target: 'on-premise', domain: null })
  const file = JSON.parse(composeFile({
    safety: safetySettings(new Store(dir)), grant: access, hosts: null, urls: publicUrls(null), secret, email,
  }).replaceAll('$$', '$'))
  assert.equal(file.services.core.environment.SMTP_HOST, 'smtp.gmail.com')
  assert.equal(file.services.admin.environment.SMTP_PORT, '587')
  assert.equal(file.services.bots.environment.SMTP_PASS, gmail.password)
  assert.equal(file.services.vibe.environment.SMTP_HOST, undefined)
  const mail = appEmail(email)
  assert.equal(mail.secrets.SMTP_PASS, gmail.password)
  assert.equal(mail.vars.SMTP_PASS, undefined)
  assert.ok(!template(email).includes(gmail.password))
})
