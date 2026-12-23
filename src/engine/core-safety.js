const crypto = require('node:crypto')
const { Stop } = require('./stop')

const mode = 'enforce'

function safetyMode(env) {
  if ((env.BLASTO_CORE_SAFETY ?? '1') !== '1' ||
    (env.CORE_SAFETY_MODE ?? mode) !== mode ||
    (env.CORE_SAFETY_FAIL_MODE ?? 'closed') !== 'closed') throw new Stop('safetyConfig')
  return mode
}

function safetySettings(store) {
  const key = store.secret('safetyKey', () =>
    JSON.stringify(crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })))
  const publicKey = crypto.createPublicKey({ key: JSON.parse(key), format: 'jwk' })
  return {
    core: { BLASTO_CORE_SAFETY_PUBLIC_KEY: publicKey.export({ format: 'jwk' }).x, BLASTO_CORE_SAFETY_REQUIRED: 'true' },
    vars: { CORE_SAFETY_MODE: mode, CORE_SAFETY_FAIL_MODE: 'closed' },
    secrets: { SIGNING_JWK: key },
  }
}

module.exports = { safetyMode, safetySettings }
