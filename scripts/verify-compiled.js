// Fails when a customer package contains raw source, source maps, tests or specs, or a companion Worker that is not minified.
// Usage: node scripts/verify-compiled.js [--asar FILE] [--dir FOLDER] [--tarball FILE]
// --dir checks every app.asar below a build folder.
const fs = require('node:fs')
const path = require('node:path')
const { parseArgs } = require('node:util')
const tar = require('tar')

const rawFile = /\.(map|py|tsx|[cm]?ts|blasto)$/i
const testPath = /(^|\/)(tests?|specs?|__tests__)\/|\.(test|spec)\.\w+$/i
const sourcePath = /(^|\/)(src|bin|scripts)\//
const readable = /\.([cm]?js|css|html)$/i
// A real reference has an address. Libraries that only build such comments do not match.
const mapReference = /\/[/*][#@]\s*sourceMappingURL=\s*[\w./:-]/
// Wrangler reads its own templates while it runs.
const runtimeSource = /^node_modules\/wrangler\/templates\//

/** Lists the files of an app.asar. Its header is JSON after four 32-bit sizes. */
function readAsar(file) {
  const data = fs.readFileSync(file)
  const start = 8 + data.readUInt32LE(4)
  const { files } = JSON.parse(data.toString('utf8', 16, 16 + data.readUInt32LE(12)))
  const walk = (items, dir) => Object.entries(items).flatMap(([key, item]) => {
    const name = dir + key
    if (item.files) return walk(item.files, name + '/')
    const offset = start + Number(item.offset)
    return { name, read: () => item.unpacked ? fs.readFileSync(path.join(file + '.unpacked', name)) : data.subarray(offset, offset + item.size) }
  })
  return walk(files, '')
}

function report(file, entries, required, problem) {
  const names = new Set(entries.map(({ name }) => name))
  const problems = [
    ...required.filter(name => !names.has(name)).map(name => `${name} is missing`),
    ...entries.flatMap(entry => problem(entry) ?? []),
  ]
  if (problems.length) throw Error(`${file} is not a compiled-only package:\n  ${problems.join('\n  ')}`)
  console.log(`${file}: ${entries.length} entries, compiled output only`)
}

const rawProblem = ({ name }) => rawFile.test(name) ? `${name} is source code or a source map` : undefined
const testProblem = ({ name }) => testPath.test(name) ? `${name} is a test or spec` : undefined
const mapProblem = ({ name, read }) => readable.test(name) && mapReference.test(read().toString()) ? `${name} refers to a source map` : undefined

// The Workers that the installer uploads itself. Minified code has no comments and no indentation.
const workerFile = /^dist-app\/workers\//
const minifiedProblem = ({ name, read }) => workerFile.test(name) && /^([ \t]+\S|\/[/*])/m.test(read().toString())
  ? `${name} is not minified` : undefined

function verifyAsar(file) {
  report(file, readAsar(file), ['dist-app/main.js', 'dist-app/preload.js', 'dist-app/cli.js', 'dist-app/renderer/index.html',
    'dist-app/workers/vibe-heartbeat.mjs', 'dist-app/workers/file-server.mjs', 'generated/blasto/program.wasm'], entry => {
    // Published dependencies keep their own folder names, such as wrangler/bin.
    if (entry.name.startsWith('node_modules/')) return runtimeSource.test(entry.name) ? undefined : rawProblem(entry)
    return rawProblem(entry) ?? testProblem(entry) ?? (sourcePath.test(entry.name) ? `${entry.name} is raw source` : mapProblem(entry) ?? minifiedProblem(entry))
  })
}

function verifyFolder(dir) {
  const files = fs.readdirSync(dir, { recursive: true }).filter(name => path.basename(name) === 'app.asar')
  if (!files.length) throw Error('No app.asar in ' + dir)
  for (const name of files) verifyAsar(path.join(dir, name))
}

async function verifyTarball(file) {
  const entries = []
  await tar.t({ file, strict: true, async onEntry(entry) {
    const text = readable.test(entry.path) ? await entry.text() : ''
    entries.push({ name: entry.path.replace(/^\.\//, ''), read: () => text })
  } })
  report(file, entries, ['blasto-package.json'], entry => rawProblem(entry) ?? testProblem(entry) ?? mapProblem(entry))
}

async function main() {
  const { values } = parseArgs({ options: { asar: { type: 'string' }, dir: { type: 'string' }, tarball: { type: 'string' } } })
  if (!Object.keys(values).length) throw Error('Pass --asar, --dir or --tarball')
  if (values.asar) verifyAsar(values.asar)
  if (values.dir) verifyFolder(values.dir)
  if (values.tarball) await verifyTarball(values.tarball)
}

if (require.main === module) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

module.exports = { verifyAsar, verifyFolder, verifyTarball }
