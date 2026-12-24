const crypto = require('node:crypto')
const { ask, strings } = require('../blasto-runtime')

// The policy is in blasto/install.blasto. This file only creates and keeps the key.
const safetyMode = ({ BLASTO_CORE_SAFETY, CORE_SAFETY_MODE, CORE_SAFETY_FAIL_MODE }) =>
  ask('ask.safetyMode', strings({ BLASTO_CORE_SAFETY, CORE_SAFETY_MODE, CORE_SAFETY_FAIL_MODE })).mode

function safetySettings(store) {
  const key = store.secret('safetyKey', () =>
    JSON.stringify(crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })))
  const publicKey = crypto.createPublicKey({ key: JSON.parse(key), format: 'jwk' }).export({ format: 'jwk' }).x
  return ask('ask.safety', { key, publicKey })
}

module.exports = { safetyMode, safetySettings }
