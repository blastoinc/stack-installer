const { spawn } = require('node:child_process')
const os = require('node:os')
const path = require('node:path')
const { Stop } = require('./stop')

// Only Core receives these optional defaults. Child tools must not inherit them.
const aiKeyNames = ['XAI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']
// Other credentials already in the environment could silently redirect an install to another account.
const ignored = [...aiKeyNames, 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CLOUDFLARE_ACCOUNT_ID',
  'CF_API_TOKEN', 'CF_API_KEY', 'CF_ACCOUNT_ID', 'PLANETSCALE_SERVICE_TOKEN', 'PLANETSCALE_SERVICE_TOKEN_ID']

const unpacked = file => file.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
const packageFile = (name, file) => unpacked(path.join(path.dirname(require.resolve(name + '/package.json')), file))
const nodeTools = {
  wrangler: () => packageFile('wrangler', 'bin/wrangler.js'),
  cf: () => packageFile('cf', 'bin/cf'),
}

function toolEnv() {
  const env = { ...process.env }
  for (const name of ignored) delete env[name]
  // Apps opened from the desktop get a short PATH that misses Docker.
  if (process.platform !== 'win32')
    env.PATH = [env.PATH, '/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.docker/bin')].join(':')
  return env
}

/**
 * Runs command-line tools without a shell. Output reaches the log only after redaction.
 * `redact` receives every line, `signal` stops the running tool.
 */
function createRunner({ log = () => {}, redact = text => text, signal } = {}) {
  return function run(command, args, { input, env = {}, cwd, onOutput, allowFailure = false } = {}) {
    const base = toolEnv()
    let file = command, list = args
    if (nodeTools[command]) {
      file = process.execPath
      list = [nodeTools[command](), ...args]
      base.ELECTRON_RUN_AS_NODE = '1'
      base.WRANGLER_SEND_METRICS = 'false'
    }
    return new Promise((resolve, reject) => {
      log('$ ' + redact([command, ...args].join(' ')))
      const child = spawn(file, list, { cwd, env: { ...base, ...env }, signal, windowsHide: true })
      const output = { stdout: '', stderr: '' }
      for (const name of ['stdout', 'stderr']) {
        child[name].setEncoding('utf8')
        child[name].on('data', text => {
          output[name] += text
          onOutput?.(text)
        })
      }
      child.on('error', error => reject(error.name === 'AbortError' ? new Stop('cancelled')
        : error.code === 'ENOENT' ? new Stop('toolMissing', { tool: command }) : error))
      child.on('close', code => {
        const text = redact((output.stdout + output.stderr).trim())
        if (code && text) log(text)
        if (code && !allowFailure) reject(new Stop('toolFailed', { tool: command }))
        else resolve({ code, ...output })
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input ?? '')
    })
  }
}

module.exports = { createRunner, toolEnv, unpacked, aiKeyNames }
