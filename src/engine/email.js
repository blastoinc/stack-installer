const { Stop } = require('./stop')

const providers = ['later', 'cloudflare', 'gmail', 'microsoft', 'icloud', 'smtp']
const microsoftModes = ['smtp', 'graph']
const mailApps = ['admin', 'core', 'bots', 'pulse', 'vibe', 'command-center']

const presets = {
  gmail: { host: 'smtp.gmail.com', port: 587, secure: false },
  microsoft: { host: 'smtp.office365.com', port: 587, secure: false },
  icloud: { host: 'smtp.mail.me.com', port: 587, secure: false },
}

const clean = value => String(value ?? '').trim()
const emailAddress = value => {
  const email = clean(value).toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : ''
}

function defaults({ target, domain, ownerEmail }) {
  const from = domain ? 'noreply@' + domain : emailAddress(ownerEmail) || 'noreply@example.com'
  return { provider: target === 'cloudflare' ? 'cloudflare' : 'later', from, fromName: 'Blasto', replyTo: from }
}

function fields(provider, microsoft) {
  if (provider === 'later') return []
  if (provider === 'cloudflare') return ['from']
  if (provider === 'gmail' || provider === 'icloud') return ['user', 'password', 'from']
  if (provider === 'microsoft') return microsoft === 'graph'
    ? ['tenant', 'clientId', 'clientSecret', 'from'] : ['user', 'password', 'from']
  if (provider === 'smtp') return ['host', 'port', 'secure', 'user', 'password', 'from']
  return []
}

function normalize(details = {}, { target, domain, ownerEmail } = {}) {
  const base = defaults({ target, domain, ownerEmail })
  const provider = details.provider === undefined || details.provider === '' ? 'later'
    : providers.includes(details.provider) ? details.provider : null
  if (!provider) throw new Stop('emailDetails')
  if (provider === 'later') return { provider }
  const microsoft = provider === 'microsoft'
    ? (microsoftModes.includes(details.microsoft) ? details.microsoft : 'smtp') : undefined
  const from = emailAddress(details.from) || emailAddress(details.user) || base.from
  if (!from) throw new Stop('emailDetails')
  const saved = { provider, from, fromName: clean(details.fromName) || base.fromName,
    replyTo: emailAddress(details.replyTo) || from, ...(microsoft && { microsoft }) }
  if (provider === 'cloudflare') {
    if (target === 'on-premise' || details.emailSecret) {
      const emailSecret = clean(details.emailSecret)
      if (emailSecret && !/^[\x20-\x7e]{8,256}$/.test(emailSecret)) throw new Stop('emailDetails')
      return { ...saved, ...(emailSecret && { emailSecret }) }
    }
    return saved
  }
  if (provider === 'microsoft' && microsoft === 'graph') {
    const tenant = clean(details.tenant), clientId = clean(details.clientId), clientSecret = clean(details.clientSecret)
    if (!/^[\w.-]{1,64}$/.test(tenant) || !/^[\w.-]{1,64}$/.test(clientId) || !/^[\x20-\x7e]{1,256}$/.test(clientSecret))
      throw new Stop('emailDetails')
    return { ...saved, tenant, clientId, clientSecret }
  }
  const preset = presets[provider]
  const host = clean(details.host || preset?.host).toLowerCase()
  const port = Number(clean(details.port) || preset?.port || 587)
  const secure = details.secure === true || details.secure === 'true' || details.secure === 'yes'
    || (!preset && port === 465)
  const user = clean(details.user)
  const password = String(details.password ?? '')
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Stop('emailDetails')
  if (!user || !/^[\x21-\x7e]{1,128}$/.test(user)) throw new Stop('emailDetails')
  if (!/^[\x20-\x7e]{1,256}$/.test(password)) throw new Stop('emailPassword')
  return { ...saved, host, port, secure: Boolean(secure), user, password }
}

function publicEmail(email) {
  if (!email || email.provider === 'later') return email?.provider ? { provider: 'later' } : null
  const { password, clientSecret, emailSecret, ...rest } = email
  return rest
}

function smtpSettings(email, { id, target }) {
  const sender = {
    EMAIL_PROVIDER: email.provider === 'microsoft' ? 'microsoft-smtp' : email.provider,
    EMAIL_FROM: email.from, EMAIL_FROM_NAME: email.fromName, EMAIL_REPLY_TO: email.replyTo,
  }
  const server = { SMTP_HOST: email.host, SMTP_PORT: String(email.port), SMTP_SECURE: String(email.secure) }
  if (id === 'core') {
    // Both Core runtimes use APP_PASSWORD for presets. iCloud has a different username field on each target.
    if (email.provider === 'icloud') return {
      vars: { ...sender, EMAIL_PROVIDER: 'apple', [target === 'cloudflare' ? 'EMAIL_USERNAME' : 'EMAIL']: email.user },
      secrets: { APP_PASSWORD: email.password },
    }
    return {
      vars: { ...sender, ...server, EMAIL_PROVIDER: email.provider, SMTP_USERNAME: email.user },
      secrets: email.provider === 'smtp' ? { SMTP_PASSWORD: email.password } : { APP_PASSWORD: email.password },
    }
  }
  // These Node adapters require implicit TLS for authentication. Admin and Pulse reject STARTTLS at startup.
  if (target === 'on-premise' && ['admin', 'bots', 'pulse'].includes(id) && !email.secure) {
    if (email.provider !== 'gmail') return { vars: sender, secrets: {} }
    Object.assign(server, { SMTP_PORT: '465', SMTP_SECURE: 'true' })
  }
  return {
    vars: { ...sender, ...server, SMTP_USER: email.user }, secrets: { SMTP_PASS: email.password },
  }
}

function graphSettings(email) {
  return {
    EMAIL_PROVIDER: 'microsoft-graph',
    EMAIL_FROM: email.from, EMAIL_FROM_NAME: email.fromName, EMAIL_REPLY_TO: email.replyTo,
    GRAPH_TENANT_ID: email.tenant, GRAPH_CLIENT_ID: email.clientId, GRAPH_CLIENT_SECRET: email.clientSecret,
  }
}

function cloudflareSettings(email, { target, accountId, secret }) {
  const vars = {
    EMAIL_PROVIDER: 'cloudflare', EMAIL_FROM: email.from, EMAIL_FROM_NAME: email.fromName, EMAIL_REPLY_TO: email.replyTo,
  }
  if (target === 'cloudflare') return { vars, secrets: {}, sendEmail: true }
  return {
    vars: { ...vars, CLOUDFLARE_ACCOUNT_ID: accountId || '' },
    secrets: secret ? { CLOUDFLARE_EMAIL_API_TOKEN: secret } : {},
    sendEmail: false,
  }
}

/** Settings for apps that send mail. Secrets stay out of vars. */
function appEmail(email, options = {}) {
  if (!email || email.provider === 'later') return { vars: {}, secrets: {}, sendEmail: false }
  if (email.provider === 'cloudflare') return cloudflareSettings(email, options)
  if (email.provider === 'microsoft' && email.microsoft === 'graph') {
    const settings = graphSettings(email)
    const { GRAPH_CLIENT_SECRET, ...vars } = settings
    return { vars, secrets: { GRAPH_CLIENT_SECRET }, sendEmail: false }
  }
  return { ...smtpSettings(email, options), sendEmail: false }
}

function applyEmail(settings, email, options = {}) {
  for (const id of mailApps) {
    if (!settings[id]) continue
    const mail = appEmail(email, { ...options, id })
    if (settings[id].vars) {
      Object.assign(settings[id].vars, mail.vars)
      settings[id].secrets = { ...settings[id].secrets, ...mail.secrets }
      settings[id].sendEmail = mail.sendEmail
    } else Object.assign(settings[id], mail.vars, mail.secrets)
  }
}

function template(email = { provider: 'later' }) {
  const lines = [
    '# Email delivery for a self-hosted Blasto install.',
    '# The installer adapts these settings for each app. Keep passwords and secrets out of logs.',
    '# EMAIL_PROVIDER is later, cloudflare, gmail, microsoft-smtp, microsoft-graph, icloud or smtp.',
    'EMAIL_PROVIDER=' + (email.provider === 'microsoft'
      ? (email.microsoft === 'graph' ? 'microsoft-graph' : 'microsoft-smtp') : (email.provider || 'later')),
    'EMAIL_FROM=' + (email.from || ''),
    'EMAIL_FROM_NAME=' + (email.fromName || 'Blasto'),
    'EMAIL_REPLY_TO=' + (email.replyTo || ''),
    '',
    '# Cloudflare Email Sending. Workers use the EMAIL binding. Self-hosted apps receive the account and sending secret.',
    'CLOUDFLARE_ACCOUNT_ID=',
    'CLOUDFLARE_EMAIL_API_TOKEN=',
    '',
    '# Gmail uses smtp.gmail.com on port 587 or port 465 for implicit TLS. Use an app password.',
    '# Microsoft 365 SMTP uses smtp.office365.com on port 587.',
    '# Apple iCloud SMTP uses smtp.mail.me.com on port 587. Use an app-specific password.',
    '# Admin, Bots and Pulse require implicit TLS with a password.',
    '# Core uses SMTP_USERNAME with SMTP_PASSWORD for custom SMTP or APP_PASSWORD for Gmail and Microsoft.',
    '# For iCloud, self-hosted Core uses EMAIL_PROVIDER=apple with EMAIL and APP_PASSWORD.',
    'SMTP_HOST=' + (email.host || ''),
    'SMTP_PORT=' + (email.port || ''),
    'SMTP_SECURE=' + (email.secure === undefined ? '' : String(email.secure)),
    'SMTP_USER=' + (email.user || ''),
    'SMTP_PASS=',
    '',
    '# Microsoft 365 Graph.',
    'GRAPH_TENANT_ID=' + (email.tenant || ''),
    'GRAPH_CLIENT_ID=' + (email.clientId || ''),
    'GRAPH_CLIENT_SECRET=',
    '',
  ]
  return lines.join('\n')
}

class Email {
  constructor({ store, hide = () => {} }) {
    this.store = store
    this.hide = hide
  }

  get current() {
    const saved = this.store.state.emailDelivery
    if (!saved) return null
    if (saved.provider === 'later') return { provider: 'later' }
    const secret = saved.provider === 'microsoft' && saved.microsoft === 'graph' ? this.store.secrets.emailGraph
      : saved.provider === 'cloudflare' ? this.store.secrets.emailCloudflare
      : this.store.secrets.emailPassword
    return { ...saved, ...(saved.provider === 'microsoft' && saved.microsoft === 'graph'
      ? { clientSecret: secret } : saved.provider === 'cloudflare' ? { emailSecret: secret } : { password: secret }) }
  }

  save(details, context) {
    const email = normalize({ ...this.current, ...details, target: context?.target }, context)
    if (email.password) {
      this.hide(email.password)
      this.store.keep('emailPassword', email.password)
    }
    if (email.clientSecret) {
      this.hide(email.clientSecret)
      this.store.keep('emailGraph', email.clientSecret)
    }
    const emailSecret = email.emailSecret || details.emailSecret
    if (email.provider === 'cloudflare' && context?.target === 'on-premise' && !emailSecret && !this.store.secrets.emailCloudflare)
      throw new Stop('emailDetails')
    if (emailSecret) {
      this.hide(emailSecret)
      this.store.keep('emailCloudflare', emailSecret)
    }
    this.store.update({ emailDelivery: publicEmail(email) })
    return publicEmail(email)
  }
}

module.exports = {
  Email, providers, microsoftModes, mailApps, presets, defaults, fields, normalize, publicEmail,
  appEmail, applyEmail, template,
}
