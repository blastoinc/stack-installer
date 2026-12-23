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
  const app = services.find(({ id }) => id === error.vars.app)?.name
  return t('error.' + error.code, { ...error.vars, app })
}

const taskName = (t, id) => {
  const app = services.find(service => service.id === id)
  return app ? t('task.app', { app: app.name }) : t('task.' + id)
}

const databaseKey = (target, database) => target === 'cloudflare' ? 'database.' + database
  : database === 'mysql' ? 'database.localMysql' : 'database.localD1'

const nodeCommand = urls => `blasto-node worker --control-plane ${urls.core} --execute`

module.exports = { catalogs, language, translator, explain, taskName, databaseKey, nodeCommand }
