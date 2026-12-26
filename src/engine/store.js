const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const defaultDir = () => path.join(os.homedir(), '.blasto', 'stack')

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(temp, text, { mode: 0o600 })
  fs.renameSync(temp, file)
}

const read = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}

// state.json records what was created. secrets.json holds passwords and keys and is readable by this user only.
class Store {
  constructor(dir = defaultDir()) {
    this.dir = dir
    this.stateFile = path.join(dir, 'state.json')
    this.secretsFile = path.join(dir, 'secrets.json')
    this.reload()
  }

  reload() {
    this.state = read(this.stateFile)
    this.secrets = read(this.secretsFile)
  }

  path(...parts) { return path.join(this.dir, ...parts) }

  update(values) {
    Object.assign(this.state, values)
    writePrivate(this.stateFile, JSON.stringify(this.state, null, 2) + '\n')
  }

  /** Returns a generated secret, creating it once so that repeated installs keep working. */
  secret(name, make = () => crypto.randomBytes(32).toString('hex')) {
    if (!this.secrets[name]) this.keep(name, make())
    return this.secrets[name]
  }

  keep(name, value) {
    this.secrets[name] = value
    writePrivate(this.secretsFile, JSON.stringify(this.secrets, null, 2) + '\n')
  }
}

// Four groups of five characters without look-alikes, about 98 bits.
function readablePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  const groups = Array.from({ length: 4 }, () =>
    Array.from({ length: 5 }, () => alphabet[crypto.randomInt(alphabet.length)]).join(''))
  return groups.join('-')
}

module.exports = { Store, writePrivate, readablePassword, defaultDir }
