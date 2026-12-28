const { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { Installer, services, cloudSignup } = require('../engine')
const { DemoInstaller } = require('../engine/demo')
const { Agent } = require('../engine/agent')
const { Background } = require('../engine/background')
const { catalogs, language, translator, explain, taskName, databaseKey, storageKey, nodeCommand, commandCenterClosed } = require('../shared/i18n')

const demo = process.argv.includes('--demo')
const page = path.join(__dirname, 'renderer/index.html')
const pages = {
  signUp: 'https://blasto.dev/signup/',
  docker: 'https://www.docker.com/products/docker-desktop/',
  apps: 'https://blasto.dev/download/',
  node: 'https://blasto.dev/node/#add-machine',
}
let window, installer, background, lang, lastPage, themePreference = 'system'
const waiting = new Map()
const themeFile = () => path.join(app.getPath('userData'), 'theme_preference.json')
const themes = new Set(['system', 'light', 'dark'])
const canvas = { light: '#F8F7FC', dark: '#141318' }

function readTheme() {
  try {
    const value = JSON.parse(fs.readFileSync(themeFile(), 'utf8')).theme_preference
    return themes.has(value) ? value : 'system'
  } catch { return 'system' }
}

function resolvedTheme(preference = themePreference) {
  return preference === 'dark' || (preference === 'system' && nativeTheme.shouldUseDarkColors) ? 'dark' : 'light'
}

function applyNativeTheme(preference) {
  themePreference = themes.has(preference) ? preference : 'system'
  nativeTheme.themeSource = themePreference
  if (window && !window.isDestroyed()) window.setBackgroundColor(canvas[resolvedTheme()])
}

function saveTheme(preference) {
  applyNativeTheme(preference)
  fs.mkdirSync(path.dirname(themeFile()), { recursive: true })
  fs.writeFileSync(themeFile(), JSON.stringify({ theme_preference: themePreference }) + '\n')
  return themePreference
}

const send = (name, value) => { if (window && !window.isDestroyed()) window.webContents.send('event', name, value) }

function question(name, value) {
  const id = String(waiting.size + 1) + Date.now()
  return new Promise(resolve => {
    waiting.set(id, resolve)
    send('question', { id, name, ...value })
  })
}

const ui = {
  browser({ url, opened, demo: pretend, ...details }) {
    if (url) lastPage = url
    if (url && !opened && !pretend) shell.openExternal(url)
    send('browser', { ...details, canOpen: Boolean(url) && !pretend })
  },
  choose: (kind, options) => question('choose', { kind, options }),
  confirm: (kind, details) => question('confirm', { kind, ...details }),
  step: (id, status) => send('step', { id, status }),
}

const present = result => result && {
  ...result, apps: services.map(({ id, name }) => ({ id, name, url: result.urls[id] })), command: nodeCommand(result.urls),
  commandCenterClosed: commandCenterClosed(result),
}

const taskList = ids => ids.map(id => ({ id, name: taskName(translator(lang), id) }))
const appList = () => services.map(({ id, name }) => ({ id, name }))

const handlers = {
  info() {
    // The program in the background may have updated the stack since this window opened.
    if (!installer.updating) installer.store?.reload()
    return {
      demo, language: lang, catalogs, version: app.getVersion(), saved: installer.saved, finished: Boolean(installer.result),
      themePreference, update: installer.updateStatus, remote: background.on,
    }
  },
  remote: on => on === true ? background.turnOn() : background.turnOff(),
  language(value) { installer.language = lang = language(value) },
  checkUpdate: () => installer.checkUpdate(),
  updatePlan: undo => ({ steps: taskList(undo ? installer.undoSteps() : installer.updateSteps()), apps: appList() }),
  async update() {
    await installer.update()
    return installer.updateStatus
  },
  async undo() {
    await installer.undo()
    return installer.updateStatus
  },
  theme: value => saveTheme(value),
  signIn: () => installer.signIn(lang),
  async cloudSignup() {
    const url = cloudSignup(lang)
    if (!demo) await shell.openExternal(url).catch(() => {})
    return url
  },
  connectCloudflare: change => installer.connectCloudflare({ change: change === true }),
  domains: accountId => installer.domains(String(accountId)),
  connectMysql: details => installer.connectMysql(details),
  connectEmail: details => installer.connectEmail(details),
  defaults: target => installer.defaults(String(target)),
  async check(choice) {
    const defaults = installer.defaults(choice.target)
    const { domain, urls } = await installer.check(choice)
    return {
      domain, apps: services.map(({ id, name }) => ({ id, name, url: urls[id] })),
      steps: taskList(installer.steps(choice.target)),
      database: databaseKey(choice.target, choice.database ?? defaults.database),
      storage: storageKey(installer.chosenStorage(choice.storage, choice.target)),
      email: choice.email?.provider ?? installer.saved?.email?.provider ?? defaults.email,
    }
  },
  install: async choice => present(await installer.install(choice)),
  result: () => present(installer.result),
  answer(id, value) {
    waiting.get(id)?.(value)
    waiting.delete(id)
  },
  open(name) {
    const app = services.find(({ id }) => id === name)
    const url = name === 'browser' ? lastPage : app ? installer.result?.urls[name] : pages[name]
    if (url && !demo) return shell.openExternal(url)
  },
  copy: text => clipboard.writeText(String(text)),
  log: () => { if (installer.logFile) shell.showItemInFolder(installer.logFile) },
}

function createWindow() {
  window = new BrowserWindow({
    width: 980, height: 760, minWidth: 720, minHeight: 600, show: false, title: 'Blasto Stack',
    backgroundColor: canvas[resolvedTheme()],
    icon: path.join(app.getAppPath(), 'build/icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.on('close', event => {
    // Closing now would leave the apps between two versions.
    if (!installer.updating) return
    event.preventDefault()
    dialog.showMessageBox(window, { type: 'info', message: translator(lang)('update.keepOpen') })
  })
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.loadFile(page)
}

// Windows starts the app this way for updates from Core. It has no window then.
if (process.argv.includes('--updates')) app.whenReady().then(() => new Agent().run()).then(() => app.quit())
else if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(() => {
  lang = language(app.getLocale())
  applyNativeTheme(readTheme())
  nativeTheme.on('updated', () => { if (themePreference === 'system') applyNativeTheme('system') })
  installer = demo ? new DemoInstaller({ ui }) : new Installer({ ui })
  installer.language = lang
  background = installer.background ?? new Background(installer)
  session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(false))
  ipcMain.on('theme', event => { event.returnValue = themePreference })
  ipcMain.handle('call', async (event, name, ...args) => {
    if (event.senderFrame?.url.split('#')[0] !== pathToFileURL(page).href || !Object.hasOwn(handlers, name)) return { ok: false }
    try {
      return { ok: true, value: await handlers[name](...args) }
    } catch (error) {
      if (error.name !== 'Stop') installer.log?.(error.stack)
      return { ok: false, code: error.code ?? 'unexpected', message: explain(translator(lang), error) }
    }
  })
  createWindow()
})
app.on('second-instance', () => {
  if (window?.isMinimized()) window.restore()
  window?.focus()
})
app.on('window-all-closed', () => {
  installer?.cancel()
  app.quit()
})
