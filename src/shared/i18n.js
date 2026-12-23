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
  const app = error.vars.app === 'core-safety' ? 'core-safety' : services.find(({ id }) => id === error.vars.app)?.name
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

const nodeCommand = urls => `blasto-node worker --control-plane ${urls.core} --execute`

module.exports = { catalogs, language, translator, explain, taskName, databaseKey, nodeCommand }
