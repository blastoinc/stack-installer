// Compiles blasto/main.blasto into the module that the installer runs, and records the checksums of both.
// --check compares the committed files without a compiler, --test-only runs the Blasto tests.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const compiler = process.env.BLASTO_BIN || 'blasto'
const root = new URL('../', import.meta.url)
const entry = 'blasto/main.blasto'
const wasi = ['--target', 'wasm32-wasip1']
const output = 'generated/blasto/program.wasm'
const manifest = new URL('generated/blasto/SHA256SUMS', root)
const blasto = (...args) => execFileSync(compiler, args, { cwd: root, stdio: 'inherit',
  env: { ...process.env, PATH: [join(homedir(), '.cargo', 'bin'), process.env.PATH].join(delimiter) } })

function checksums() {
  const sources = readdirSync(new URL('blasto/', root)).filter(name => name.endsWith('.blasto')).sort()
  return [...sources.map(name => 'blasto/' + name), output].map(file =>
    createHash('sha256').update(readFileSync(new URL(file, root))).digest('hex') + '  ' + file + '\n').join('')
}

if (process.argv.includes('--check')) {
  if (readFileSync(manifest, 'utf8') !== checksums())
    throw Error('Blasto files changed. Run npm run build:blasto and commit generated/blasto.')
} else if (process.argv.includes('--test-only')) {
  blasto('test', entry)
  blasto('test', entry, ...wasi)
} else {
  mkdirSync(new URL('generated/blasto/', root), { recursive: true })
  blasto('build', entry, ...wasi, '--release', '-o', output)
  writeFileSync(manifest, checksums())
}
