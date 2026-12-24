const fs = require('node:fs')
const path = require('node:path')
const { Stop } = require('./stop')

const storages = ['local', 'node', 'r2', 's3', 'azure_blob', 'gcs']
const cloudStorages = ['r2', 's3', 'azure_blob', 'gcs']
const defaultFileServers = 2
const fileServerPort = 8090
const objectPath = '/data/objects'
const r2Bucket = 'blasto-objects'

const fileServersOf = (storage, count) => storage === 'node' ? Number(count ?? defaultFileServers) : null

/** Fills the optional storage choice. Local disk is the default and needs no cloud account. */
function normalizeStorage({ storage, storageDir, fileServers } = {}) {
  storage ??= 'local'
  if (!storages.includes(storage)) throw new Stop('choiceInvalid')
  const choice = { storage, storageDir: null, fileServers: fileServersOf(storage, fileServers) }
  if (storage === 'local' && storageDir) {
    const dir = path.resolve(String(storageDir).trim())
    if (!path.isAbsolute(dir) || dir.includes('\0')) throw new Stop('storageDirInvalid')
    choice.storageDir = dir
  }
  if (storage === 'node' && (!Number.isInteger(choice.fileServers) || choice.fileServers < 1 || choice.fileServers > 8))
    throw new Stop('choiceInvalid')
  return choice
}

function sameStorage(saved, choice) {
  const previous = normalizeStorage(saved ?? {})
  return previous.storage === choice.storage && previous.storageDir === choice.storageDir && previous.fileServers === choice.fileServers
}

/** Creates the local folder when the customer picked one. The default stays inside Docker or the apps. */
function prepareLocalDir(storageDir) {
  if (!storageDir) return
  try {
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    fs.accessSync(storageDir, fs.constants.W_OK)
  } catch { throw new Stop('storageDirInvalid') }
}

const present = (env, names) => Object.fromEntries(names.filter(name => env[name]).map(name => [name, env[name]]))

/** Copies cloud settings that are already in the environment. The installer never asks for them. */
function cloudSecrets(storage, env = process.env) {
  if (storage === 's3') return present(env, ['S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_SESSION_TOKEN', 'S3_BUCKET', 'S3_REGION'])
  if (storage === 'azure_blob') return present(env, ['AZURE_STORAGE_ACCOUNT', 'AZURE_STORAGE_CONTAINER', 'AZURE_STORAGE_SAS_TOKEN', 'AZURE_BLOB_ENDPOINT'])
  if (storage === 'gcs') return present(env, ['GCS_BUCKET', 'GCS_PROJECT_ID', 'GCS_ACCESS_TOKEN', 'GCS_ENDPOINT'])
  if (storage === 'r2') return present(env, ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'S3_ENDPOINT'])
  return {}
}

function objectVars({ storage, storageDir, fileServers }, { target, secret } = {}) {
  const vars = { OBJECT_STORAGE_BACKEND: storage }
  if (storage === 'local') vars.OBJECT_STORAGE_PATH = target === 'on-premise' ? objectPath : (storageDir || 'objects')
  if (storage === 'node') {
    vars.FILE_SERVER_URL = target === 'on-premise' ? 'http://127.0.0.1:' + fileServerPort : undefined
    vars.OBJECT_STORAGE_NODES = String(fileServers)
    if (secret) vars.FILE_SERVER_TOKEN = secret('fileServerToken')
  }
  if (storage === 'r2') vars.R2_BUCKET_NAME = r2Bucket
  return Object.fromEntries(Object.entries(vars).filter(([, value]) => value !== undefined))
}

function objectSecrets(choice, { env, secret } = {}) {
  const secrets = cloudSecrets(choice.storage, env)
  if (choice.storage === 'node' && secret) secrets.FILE_SERVER_TOKEN = secret('fileServerToken')
  return secrets
}

const fileServerIds = count => Array.from({ length: count }, (_, index) => 'file-server-' + (index + 1))

module.exports = {
  storages, cloudStorages, defaultFileServers, fileServerPort, objectPath, r2Bucket,
  normalizeStorage, sameStorage, prepareLocalDir, cloudSecrets, objectVars, objectSecrets, fileServerIds,
}
