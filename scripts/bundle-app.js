// Bundles and minifies the app and its command line into dist-app, the only Blasto code in the packages.
// `npm start`, the tests and the screenshots keep running from src.
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild') // Wrangler installs it and pins its version.

const root = path.join(__dirname, '..')
const out = path.join(root, 'dist-app')
const minified = { minify: true, sourcemap: false, legalComments: 'none' }

fs.rmSync(out, { recursive: true, force: true })
esbuild.buildSync({
  ...minified, absWorkingDir: root, outdir: out, bundle: true, platform: 'node', logLevel: 'warning',
  // Electron and the runtime dependencies stay in node_modules.
  packages: 'external',
  entryPoints: { main: 'src/gui/main.js', preload: 'src/gui/preload.js', cli: 'bin/blasto-stack.js' },
})
// The compiled Blasto rules stay in generated/blasto, which is as far from dist-app as from src.
// The engine reads these next to its own file.
fs.cpSync(path.join(root, 'src/engine/sql'), path.join(out, 'sql'), { recursive: true })
// Cloudflare runs these. They import nothing, so each one stays a single module.
fs.mkdirSync(path.join(out, 'workers'))
for (const name of fs.readdirSync(path.join(root, 'src/engine/workers')))
  fs.writeFileSync(path.join(out, 'workers', name),
    esbuild.transformSync(fs.readFileSync(path.join(root, 'src/engine/workers', name), 'utf8'), { ...minified, format: 'esm' }).code)

fs.mkdirSync(path.join(out, 'renderer'))
for (const name of fs.readdirSync(path.join(root, 'src/gui/renderer'))) {
  const loader = path.extname(name).slice(1)
  const text = fs.readFileSync(path.join(root, 'src/gui/renderer', name), 'utf8')
  const code = loader === 'html' ? text : esbuild.transformSync(text, { ...minified, loader }).code
  // The bundled pages are one folder closer to the assets.
  fs.writeFileSync(path.join(out, 'renderer', name), code.replaceAll('../../../assets/', '../../assets/'))
}
