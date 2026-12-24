// Syntax, JSON and naming checks for the whole repository.
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const banned = new RegExp(['blasto' + '333', 'fore' + 'man', 'blasto' + 'clean'].join('|'), 'i')
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).trim().split('\n')
for (const file of files.filter(name => fs.existsSync(name))) {
  if (/\.(png|woff2|wasm)$/.test(file)) continue
  const text = fs.readFileSync(file, 'utf8')
  if (banned.test(file + '\n' + text)) throw Error('Retired or unrelated product name in ' + file)
  if (/\.(json|blasto|blastospec|md|m?js|html)$/.test(file) && text.includes('\u2014')) throw Error('Em dash in ' + file)
  if (/\.(json|blastospec)$/.test(file)) JSON.parse(text)
  if (/\.m?js$/.test(file)) execFileSync(process.execPath, ['--check', path.resolve(file)], { stdio: 'inherit' })
}
