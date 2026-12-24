const catalogs = { en: require('./locales/en.json'), es: require('./locales/es.json') }
const { services } = require('../engine/services')

const language = value => /^es\b/i.test(value ?? '') ? 'es' : 'en'

function translator(code) {
  const catalog = catalogs[code]
  return (key, vars = {}) => (catalog[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '')
}

/** Turns any error into one plain sentence. */
function explain(t, error) {
  if (error?.name !== 'Stop') return t('error.unexpected')
  // The billing database belongs to the website, which is not one of the apps.
  const app = error.vars.app === 'core-safety' ? 'core-safety' : services.find(({ id }) => id === error.vars.app)?.name ?? 'Blasto'
  return t('error.' + error.code, { ...error.vars, app })
}

const taskName = (t, id) => {
  const app = services.find(service => service.id === id)
  return app ? t('task.app', { app: app.name }) : t('task.' + id)
}

const databaseKeys = {
  cloudflare: { mysql: 'database.mysql', d1: 'database.d1', 'own-mysql': 'database.own' },
  'on-premise': { mysql: 'database.localMysql', d1: 'database.localD1', 'own-mysql': 'database.localOwn' },
}
const databaseKey = (target, database) => databaseKeys[target][database]
const storageKey = storage => 'storage.' + storage

const nodeCommand = urls => `blasto-node worker --control-plane ${urls.core} --execute`

/** Command Center needs a Core with an HTTPS address, so nobody can sign in to it on a single computer. */
const commandCenterClosed = ({ urls }) => !urls.core.startsWith('https:')

module.exports = { catalogs, language, translator, explain, taskName, databaseKey, storageKey, nodeCommand, commandCenterClosed }
