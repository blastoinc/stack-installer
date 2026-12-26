const { ask, write, strings } = require('../blasto-runtime')
const catalogs = { en: require('./locales/en.json'), es: require('./locales/es.json') }

// blasto/i18n.blasto picks the texts. The sentences themselves are in the locale catalogs.
const language = value => write('text.language', value ?? '')

function translator(code) {
  const catalog = catalogs[code]
  return (key, vars) => {
    const text = catalog[key] ?? key
    return text.includes('{') ? write('make.text', { name: text, values: strings(vars) }) : text
  }
}

/** Turns any error into one plain sentence. */
function explain(t, error) {
  if (error?.name !== 'Stop') return t('error.unexpected')
  return t('error.' + error.code, { ...error.vars, app: write('text.problemApp', error.vars.app ?? '') })
}

function taskName(t, id) {
  const { key, app } = ask('text.task', id)
  return t(key, { app })
}

const databaseKey = (target, database) => write('ask.databaseKey', strings({ target, database })) || undefined
const storageKey = storage => write('text.storageKey', storage)
const nodeCommand = urls => write('text.nodeCommand', urls.core)

/** Command Center needs a Core with an HTTPS address, so nobody can sign in to it on a single computer. */
const commandCenterClosed = ({ urls }) => Boolean(urls?.['command-center']) && ask('text.commandCenterClosed', urls.core)

module.exports = { catalogs, language, translator, explain, taskName, databaseKey, storageKey, nodeCommand, commandCenterClosed }
