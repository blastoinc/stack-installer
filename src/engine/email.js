const { ask, write, strings, whole, constants } = require('../blasto-runtime')

// The rules are in blasto/email.blasto. This file keeps the choice in the store and its secret in secrets.json.
const { providers, microsoftModes, mailApps, mailSecretFields, presets } = constants()

const names = ['provider', 'microsoft', 'from', 'fromName', 'replyTo', 'host', 'port', 'secure', 'user', 'password',
  'tenant', 'clientId', 'clientSecret', 'emailSecret']
const mailRequest = email => strings(email, names)

const defaults = ({ target, domain, ownerEmail }) => ask('ask.mailDefaults', strings({ target, domain, owner: ownerEmail }))
const fields = (provider, microsoft) => ask('ask.mailFields', strings({ provider, microsoft }))
const credential = ({ provider, microsoft }) => ask('ask.mailCredential', strings({ provider, microsoft }))

/** Checks and completes what a person entered. `needsSecret` is set when no sending secret is known yet. */
function normalize(details = {}, { target, domain, ownerEmail, needsSecret = false } = {}) {
  const typed = mailRequest(details)
  // A password may start or end with a space.
  for (const name of names) if (name !== 'password' && name !== 'provider') typed[name] = typed[name].trim()
  if (typed.port) typed.port = whole(typed.port)
  return ask('make.mail', { details: typed, target: target ?? '', domain: domain ?? '', owner: ownerEmail ?? '', needsSecret })
}

/** The choice without its secrets, for state.json and the front ends. */
function publicEmail(email) {
  if (!email?.provider) return null
  return Object.fromEntries(Object.entries(email).filter(([name]) => !mailSecretFields.includes(name)))
}

/** Settings for one app that sends mail. Secrets stay out of vars. */
const appEmail = (email, { id = '', target = '', accountId, secret } = {}) =>
  ask('make.appMail', { mail: mailRequest({ ...email, emailSecret: secret }), id, target, accountId: accountId ?? '' })

const template = email => write('make.mailTemplate', mailRequest(email))

class Email {
  constructor({ store, hide = () => {} }) {
    this.store = store
    this.hide = hide
  }

  get current() {
    const saved = this.store.state.emailDelivery
    if (!saved || saved.provider === 'later') return saved ? { provider: 'later' } : null
    const { store, field } = credential(saved)
    return { ...saved, [field]: this.store.secrets[store] }
  }

  save(details, context = {}) {
    const email = normalize({ ...this.current, ...details }, { ...context, needsSecret: !this.store.secrets.emailCloudflare })
    const { store, field } = credential(email)
    if (email[field]) {
      this.hide(email[field])
      this.store.keep(store, email[field])
    }
    this.store.update({ emailDelivery: publicEmail(email) })
    return publicEmail(email)
  }
}

module.exports = {
  Email, providers, microsoftModes, mailApps, presets, defaults, fields, normalize, publicEmail, appEmail, mailRequest, template,
}
