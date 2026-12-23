const crypto = require('node:crypto')
const { Stop } = require('./stop')

// A retry must keep the original topology, including installs predating this option.
function safetyMode(env, saved) {
  if (env.BLASTO_CORE_SAFETY === undefined) return saved?.safetyMode
  if (!['0', '1'].includes(env.BLASTO_CORE_SAFETY)) throw new Stop('safetyConfig')
  const mode = env.BLASTO_CORE_SAFETY === '1' ? env.CORE_SAFETY_MODE ?? 'shadow' : undefined
  if (mode !== undefined && (!['shadow', 'enforce'].includes(mode) ||
    (env.CORE_SAFETY_FAIL_MODE ?? 'closed') !== 'closed')) throw new Stop('safetyConfig')
  if (saved && saved.safetyMode !== mode) throw new Stop('installDifferent')
  return mode
}

function safetySettings(store, mode) {
  const key = store.secret('safetyKey', () =>
    JSON.stringify(crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })))
  const publicKey = crypto.createPublicKey({ key: JSON.parse(key), format: 'jwk' })
  return {
    core: { BLASTO_CORE_SAFETY_PUBLIC_KEY: publicKey.export({ format: 'jwk' }).x, BLASTO_CORE_SAFETY_REQUIRED: 'true' },
    vars: { CORE_SAFETY_MODE: mode, CORE_SAFETY_FAIL_MODE: 'closed' },
    secrets: { CORE_SAFETY_PRIVATE_KEY: key },
  }
}

module.exports = { safetyMode, safetySettings }
