const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { ask } = require('../blasto-runtime')
const { writePrivate } = require('./store')
const { Stop } = require('./stop')

const name = 'dev.blasto.stack.updates'
const unit = 'blasto-stack-updates.service'
const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
/** systemd expands % and $ even inside quotes. */
const quoted = text => JSON.stringify(text).replaceAll('%', '%%').replaceAll('$', '$$$$')

const start = (file, args, env) => spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, env }).unref()

/** Blasto chooses what a person is told, and `ask` throws it. */
const refuse = event => ask('text.agentStop', event)

/**
 * Starts the program for updates from Core together with this user account, with what the system already has: launchd,
 * systemd or the Run list of Windows. It is off until somebody turns it on.
 */
class Background {
  constructor(installer, { platform = process.platform, home = os.homedir(), uid = process.getuid?.(), program = installedProgram,
    launch = start, systemDir = '/etc/systemd/system' } = {}) {
    Object.assign(this, { installer, store: installer.store, run: installer.shared.run, platform, home, uid, program, launch, systemDir })
    this.file = this.store.path('agent.json')
    this.switchFile = this.store.path('agent.on')
    this.pidFile = this.store.path('agent.pid')
  }

  /** What the program remembers. Only the program writes this file. The app can be open at the same time and uses the next two. */
  read() { return fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {} }
  keep(values) { writePrivate(this.file, JSON.stringify({ ...this.read(), ...values }, null, 2) + '\n') }

  /** The choice of the owner. The program never writes it, so it cannot bring an old choice back. */
  get on() { return fs.existsSync(this.switchFile) }
  set on(value) { value ? writePrivate(this.switchFile, '') : fs.rmSync(this.switchFile, { force: true }) }

  /** The program that works now. A second copy, for example after the app was installed again, takes over from the first one. */
  claim(pid) { writePrivate(this.pidFile, String(pid)) }
  owns(pid) { return fs.existsSync(this.pidFile) && fs.readFileSync(this.pidFile, 'utf8') === String(pid) }

  get service() {
    if (this.platform === 'darwin') return path.join(this.home, 'Library/LaunchAgents', name + '.plist')
    if (this.uid === 0) return path.join(this.systemDir, unit)
    return path.join(this.home, '.config/systemd/user', unit)
  }

  systemctl(...args) { return this.run('systemctl', [...(this.uid === 0 ? [] : ['--user']), ...args]) }

  async turnOn() {
    if (!this.store.state.result) refuse('empty')
    // Starting again would end the program in the middle of its work.
    if (this.installer.updates.elsewhere) refuse('running')
    const { file, args, window } = this.program(this.platform)
    this.on = true
    try {
      if (this.platform === 'win32') await this.startWindows(file, args, window)
      else if (this.platform === 'darwin') await this.startMac(file, args)
      else await this.startLinux(file, args)
    } catch (error) {
      this.on = false
      if (error instanceof Stop) refuse('refused')
      throw error
    }
  }

  async startWindows(file, args, window) {
    const command = [file, ...args].map(part => `"${part}"`).join(' ')
    await this.run('reg', ['add', runKey, '/v', name, '/t', 'REG_SZ', '/d', command, '/f'])
    const env = { ...process.env }
    if (window) delete env.ELECTRON_RUN_AS_NODE
    this.launch(file, args, env)
  }

  async startMac(file, args) {
    fs.mkdirSync(path.dirname(this.service), { recursive: true })
    fs.writeFileSync(this.service, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${[file, ...args].map(part => `<string>${xml(part)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>60</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`)
    // An older copy may still be loaded from another place of the app.
    await this.run('launchctl', ['bootout', `gui/${this.uid}/${name}`], { allowFailure: true })
    await this.run('launchctl', ['bootstrap', `gui/${this.uid}`, this.service])
  }

  async startLinux(file, args) {
    fs.mkdirSync(path.dirname(this.service), { recursive: true })
    fs.writeFileSync(this.service, `[Unit]
Description=Blasto Stack updates from Blasto Core
After=network-online.target

[Service]
ExecStart=${[file, ...args].map(quoted).join(' ')}
Environment=ELECTRON_RUN_AS_NODE=1
Environment=${quoted('HOME=' + this.home)}
Restart=on-failure
RestartSec=60

[Install]
WantedBy=${this.uid === 0 ? 'multi-user.target' : 'default.target'}
`)
    await this.systemctl('daemon-reload')
    await this.systemctl('enable', unit)
    await this.systemctl('restart', unit)
    // Keeps it running on a server where nobody is signed in. Some systems do not allow this.
    if (this.uid !== 0) await this.run('loginctl', ['enable-linger'], { allowFailure: true })
  }

  /** The program ends by itself within a minute after this. An update that runs now is finished first. */
  async turnOff() {
    this.on = false
    if (this.platform === 'win32') return void await this.run('reg', ['delete', runKey, '/v', name, '/f'], { allowFailure: true })
    if (this.platform !== 'darwin') await this.run('systemctl', [...(this.uid === 0 ? [] : ['--user']), 'disable', unit], { allowFailure: true })
    fs.rmSync(this.service, { force: true })
  }
}

/** How to start this program again after the app was closed. Places that change or disappear do not work for that. */
function installedProgram(platform) {
  const { execPath } = process
  if (process.env.APPIMAGE || /^\/Volumes\/|\/AppTranslocation\//.test(execPath)) refuse('place')
  // The command line of Windows would leave a black window open, so the app itself runs there without one.
  if (platform === 'win32' && process.versions.electron) return { file: execPath, args: ['--updates'], window: true }
  // Next to this file in the app, and in bin in the repository.
  const script = [path.join(__dirname, 'cli.js'), path.join(__dirname, '../../bin/blasto-stack.js')].find(file => fs.existsSync(file))
  return { file: execPath, args: [script, 'agent'] }
}

module.exports = { Background }
