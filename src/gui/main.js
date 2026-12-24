const { app, BrowserWindow, clipboard, ipcMain, nativeTheme, session, shell } = require('electron')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { Installer, services } = require('../engine')
const { DemoInstaller } = require('../engine/demo')
const { catalogs, language, translator, explain, taskName, databaseKey, storageKey, nodeCommand, commandCenterClosed } = require('../shared/i18n')

const demo = process.argv.includes('--demo')
const page = path.join(__dirname, 'renderer/index.html')
const pages = {
  signUp: 'https://blasto.dev/signup/',
  docker: 'https://www.docker.com/products/docker-desktop/',
  node: 'https://blasto.dev/node/',
}
let window, installer, lang, lastPage
const waiting = new Map()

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

const handlers = {
  info: () => ({
    demo, language: lang, catalogs, version: app.getVersion(), saved: installer.saved, finished: Boolean(installer.result),
  }),
  language(value) { lang = language(value) },
  signIn: () => installer.signIn(lang),
  connectCloudflare: change => installer.connectCloudflare({ change: change === true }),
  domains: accountId => installer.domains(String(accountId)),
  connectMysql: details => installer.connectMysql(details),
  connectEmail: details => installer.connectEmail(details),
  async check(choice) {
    const { domain, urls, safetyMode } = await installer.check(choice)
    const t = translator(lang)
    return {
      domain, safetyMode, apps: services.map(({ id, name }) => ({ id, name, url: urls[id] })),
      steps: installer.steps(choice.target).map(id => ({ id, name: taskName(t, id) })),
      database: databaseKey(choice.target, choice.database),
      storage: storageKey(choice.storage ?? 'local'),
      email: choice.email?.provider ?? installer.saved?.email?.provider ?? 'later',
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
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1e1d' : '#f7f6f2',
    icon: path.join(app.getAppPath(), 'build/icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.loadFile(page)
}

if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(() => {
  lang = language(app.getLocale())
  installer = demo ? new DemoInstaller({ ui }) : new Installer({ ui })
  session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(false))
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
