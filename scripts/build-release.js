// Builds the ready-to-upload apps that customers download. Customers have no access to the
// app repositories and no build tools, so every database choice is bundled here.
// Usage: node scripts/build-release.js --version 1.0.0 [--only core] [--source DIR] [--out DIR]
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { parseArgs } = require('node:util')
const tar = require('tar')
const { sha256 } = require('../src/engine/packages')
const { verifyTarball } = require('./verify-compiled')

const { values } = parseArgs({ options: {
  version: { type: 'string' }, only: { type: 'string' },
  source: { type: 'string', default: 'out/source' }, out: { type: 'string', default: 'out/release' },
} })
if (!/^\d+\.\d+\.\d+$/.test(values.version ?? '')) throw Error('Pass --version, for example 1.0.0')

const wrangler = path.join(path.dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js')
// Valid shapes for the setup scripts. The installer writes the real IDs.
const placeholders = { hyperdrive: '0'.repeat(32), d1: '00000000-0000-0000-0000-000000000000' }
const run = (command, args, cwd, env = {}) =>
  execFileSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } })

const setup = (script, extra = []) => (dir, database) =>
  run('node', [script, ...extra, '--database', database, '--id', placeholders[database]], dir)
const install = dir => run('npm', [fs.existsSync(path.join(dir, 'package-lock.json')) ? 'ci' : 'install', '--no-audit', '--no-fund'], dir)

const recipes = {
  admin: { prepare: install, setup: setup('scripts/setup.mjs'), config: 'wrangler.jsonc' },
  // Core and Bots use one bundle for both databases.
  core: { prepare: dir => install(path.join(dir, 'cloudflare')), config: 'cloudflare/wrangler.jsonc' },
  'core-safety': { prepare: install, config: 'wrangler.toml' },
  bots: { prepare: install, config: 'wrangler.jsonc' },
  pulse: { prepare: install, setup: setup('scripts/setup.js'), config: 'wrangler.jsonc' },
  vibe: {
    prepare: install,
    setup(dir, database) {
      setup('worker/setup.mjs')(dir, database)
      run('node', ['worker/build.mjs'], dir)
    },
    config: 'worker/wrangler.local.jsonc',
  },
  'command-center': {
    prepare(dir) {
      install(path.join(dir, 'web'))
      run('npm', ['run', 'build'], path.join(dir, 'web'))
    },
    setup: setup('scripts/setup.mjs', ['--runtime', 'cloudflare']), config: 'web/wrangler.toml',
  },
}

function checkout(id, { repository, ref }) {
  const dir = path.resolve(values.source, id)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    execFileSync('gh', ['repo', 'clone', repository, dir, '--', '--depth', '1', '--branch', ref], { stdio: 'inherit' })
  }
  return dir
}

// Wrangler always writes a source map and a comment that refers to it.
const mapComment = /^[ \t]*(\/\/[#@]\s*sourceMappingURL=\S+|\/\*[#@]\s*sourceMappingURL=[^*\n]+\*\/)[ \t]*$/gm
function stripSourceMaps(dir) {
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())) {
    const file = path.join(entry.parentPath, entry.name)
    if (entry.name.endsWith('.map')) fs.rmSync(file)
    else if (/\.([cm]?js|css)$/.test(entry.name)) {
      const text = fs.readFileSync(file, 'utf8'), clean = text.replace(mapComment, '')
      if (clean !== text) fs.writeFileSync(file, clean)
    }
  }
}

async function build(id, source) {
  const { unstable_readConfig: readConfig } = await import('wrangler')
  const dir = checkout(id, source)
  const recipe = recipes[id]
  recipe.prepare(dir)
  const target = path.resolve(values.out, 'build', id)
  fs.rmSync(target, { recursive: true, force: true })
  const variants = {}
  for (const database of Object.keys(placeholders)) {
    recipe.setup?.(dir, database)
    const file = path.join(dir, recipe.config)
    const outdir = path.join(target, database)
    execFileSync('node', [wrangler, 'deploy', '--dry-run', '--minify', '--config', file, '--outdir', outdir],
      { cwd: path.dirname(file), stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } })
    for (const name of fs.readdirSync(outdir)) if (name === 'README.md') fs.rmSync(path.join(outdir, name))
    const config = readConfig({ config: file })
    const main = path.basename(config.main).replace(/\.\w+$/, '.js')
    if (!fs.existsSync(path.join(outdir, main))) throw Error(`${id}: ${main} is missing from the bundle`)
    if (config.assets?.directory) fs.cpSync(path.resolve(path.dirname(file), config.assets.directory), path.join(target, 'assets'), { recursive: true })
    variants[database] = {
      dir: database, main,
      config: {
        compatibility_date: config.compatibility_date, compatibility_flags: config.compatibility_flags,
        durable_objects: config.durable_objects, migrations: config.migrations, rules: config.rules,
        observability: config.observability, vars: config.vars,
        ...(id === 'core-safety' && { ai: config.ai }),
        ...(config.assets?.directory && { assets: { directory: 'assets', run_worker_first: config.assets.run_worker_first,
          not_found_handling: config.assets.not_found_handling } }),
      },
    }
  }
  stripSourceMaps(target)
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  fs.writeFileSync(path.join(target, 'blasto-package.json'),
    JSON.stringify({ schema: 'blasto.stack.package.v1', id, version: values.version, commit, variants }, null, 2))
  const file = `blasto-${id}-${values.version}.tgz`
  await tar.c({ gzip: true, portable: true, file: path.resolve(values.out, file), cwd: target }, fs.readdirSync(target).sort())
  await verifyTarball(path.resolve(values.out, file))
  return { file, sha256: sha256(fs.readFileSync(path.resolve(values.out, file))) }
}

async function main() {
  const sources = Object.entries(require('../release.json')).filter(([id]) => !values.only || id === values.only)
  fs.mkdirSync(values.out, { recursive: true })
  const packages = {}
  for (const [id, source] of sources) packages[id] = await build(id, source)
  fs.writeFileSync(path.join(values.out, 'release.json'), JSON.stringify({ version: values.version, packages }, null, 2) + '\n')
}
main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
