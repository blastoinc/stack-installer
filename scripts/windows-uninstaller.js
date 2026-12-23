// electron-builder calls this for every file it would sign. Azure signs through a GitHub action instead, which cannot
// reach the uninstaller, because it exists only while the installer is built. The first build keeps a copy of it.
// After the action has signed that copy, the second build puts it into the installer.
const fs = require('node:fs')
const path = require('node:path')

const kept = path.join(__dirname, '../dist/uninstaller/uninstaller.exe')

module.exports = async ({ path: file }) => {
  if (!file.endsWith('__uninstaller.exe')) return
  if (fs.existsSync(kept)) return fs.copyFileSync(kept, file)
  fs.mkdirSync(path.dirname(kept), { recursive: true })
  fs.copyFileSync(file, kept)
}
