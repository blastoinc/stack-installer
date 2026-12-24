const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { catalogs } = require('../src/shared/i18n')

const root = path.join(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const theme = JSON.parse(read('spec/theme.blastospec'))
const service = JSON.parse(read('spec/service.blastospec'))
const i18n = JSON.parse(read('spec/i18n.blastospec'))
const css = read('src/gui/renderer/styles.css')
const html = read('src/gui/renderer/index.html')
const gui = ['src/gui/main.js', 'src/gui/preload.js', 'src/gui/renderer/app.js', 'src/gui/renderer/theme.js',
  'src/gui/renderer/index.html', 'src/gui/renderer/styles.css'].map(read).join('\n')

test('the installer theme contract matches the locked 06 and 03 themes', () => {
  assert.equal(service.theme, 'spec/theme.blastospec')
  assert.equal(theme.setting, 'theme_preference')
  assert.deepEqual(theme.values, ['system', 'light', 'dark'])
  assert.equal(theme.default, 'system')
  assert.equal(theme.light.id, '06-iridescent-horizon')
  assert.equal(theme.dark.id, '03-dusk-atelier')
  assert.equal(theme.light.canvas, '#F8F7FC')
  assert.equal(theme.dark.canvas, '#141318')
  assert.equal(theme.storage.localStorage, 'blasto.theme_preference')
})

test('the window applies theme_preference before first paint and keeps the choice', () => {
  assert.match(html, /<script src="theme.js"><\/script>/)
  assert.match(html, /data-theme="system"/)
  assert.match(html, /data-theme-value="system"/)
  assert.match(html, /data-theme-value="light"/)
  assert.match(html, /data-theme-value="dark"/)
  assert.match(read('src/gui/renderer/theme.js'), /blasto\.theme_preference/)
  assert.match(read('src/gui/renderer/app.js'), /theme_preference|THEME_KEY/)
  assert.match(read('src/gui/main.js'), /theme_preference/)
  assert.match(read('src/gui/preload.js'), /themePreference/)
  assert.match(css, /prefers-color-scheme:\s*dark/)
  assert.match(css, /:root\[data-theme="dark"\]/)
})

test('installer surfaces use the locked tokens and none of the earlier warm gray palette', () => {
  for (const token of ['#F8F7FC', '#F0EEF9', '#FFFFFF', '#161529', '#5B587A', '#E3E0F2', '#CDC8E8', '#7C3AED',
    '#141318', '#1B1A22', '#1E1D24', '#262530', '#F6F5FA', '#A4A1B5', '#2E2C3A', '#3F3C50', '#FF785A',
    '#0D9488', '#EA580C', '#E11D48', '#38BDF8', '#8B5CF6', '#34D399', '#FBBF24', '#FB7185', '#60A5FA', '#C084FC'])
    assert.match(css, new RegExp(token, 'i'), token)
  assert.match(css, /Outfit/)
  assert.match(css, /Geist/)
  assert.match(css, /border-radius: var\(--radius-button\)|--radius-button: 11px/)
  assert.match(css, /--radius-input: 10px/)
  assert.match(css, /--radius-card: 16px/)
  assert.match(css, /--radius-dialog: 20px/)
  assert.match(css, /--radius-pill: 999px/)
  assert.doesNotMatch(gui, /#f7f6f2|#fffefa|#1f1e1d|#ad4828|#f29a75|#d9d9cf|#5b5c53/i)
  assert.doesNotMatch(gui, /Space Grotesk|:root\.dark|classList\.toggle\('dark'\)/)
})

test('theme and status labels exist in both languages', () => {
  for (const key of i18n.themeLabels) {
    assert.ok(catalogs.en[key], key)
    assert.ok(catalogs.es[key], key)
  }
})
