const fs = require('node:fs')
const path = require('node:path')
const { ask, strings, whole, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')

// The rules are in blasto/storage.blasto. This file reads the environment and creates the folder.
const { storages, cloudNames, fileServerPort, objectPath, r2Bucket } = constants()

const storageIn = ({ storage, storageDir, fileServers } = {}) =>
  ({ storage: storage ?? '', dir: storageDir ?? '', servers: fileServers == null ? '' : whole(fileServers) })

/** The database, files and email a new install uses until someone changes them. */
const installDefaults = target => ask('ask.installDefaults', strings({ target: target ?? '' }))

/** A chosen store stays. A new install uses the default for the place. An older install without a file choice keeps local disk. */
const chosenStorage = ({ storage, target, saved, started } = {}) =>
  ask('ask.chosenStorage', strings({ storage: storage ?? '', target: target ?? '', saved: saved ?? '', started: started ? '1' : '' })).storage

/** Fills the optional storage choice. Missing storage uses the default for the place. */
function normalizeStorage({ storage, storageDir, fileServers, target } = {}) {
  storage ??= installDefaults(target).storage
  const dir = storage === 'local' && storageDir ? path.resolve(String(storageDir).trim()) : undefined
  return ask('make.storage', storageIn({ storage: String(storage), storageDir: dir, fileServers }))
}

/** Creates the local folder when the customer picked one. The default stays inside Docker or the apps. */
function prepareLocalDir(storageDir) {
  if (!storageDir) return
  try {
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    fs.accessSync(storageDir, fs.constants.W_OK)
  } catch { throw new Stop('storageDirInvalid') }
}

/** Copies cloud settings that are already in the environment. The installer never asks for them. */
const cloudSecrets = (storage, env = process.env) =>
  Object.fromEntries((cloudNames[storage] ?? []).filter(name => env[name]).map(name => [name, env[name]]))

/** The storage part of SettingsIn. */
const storageRequest = choice => ({ storage: storageIn(choice), cloud: choice ? cloudSecrets(choice.storage, choice.env) : {} })

const fileServerIds = count => ask('text.fileServers', String(count))

module.exports = {
  storages, fileServerPort, objectPath, r2Bucket, installDefaults, chosenStorage, normalizeStorage, prepareLocalDir, cloudSecrets, storageIn, storageRequest, fileServerIds,
}
