const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { world, release, json, tempDir } = require('./helpers')
const { Agent } = require('../src/engine/agent')
const { Background } = require('../src/engine/background')
const { Stop } = require('../src/engine/stop')

const code = expected => error => error.code === expected
const choices = { 'on-premise': { target: 'on-premise', database: 'mysql' },
  cloudflare: { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' } }

/** Version 1.0.0 is installed, 1.1.0 is on offer and the program in the background is on. `core` is what Core answers. */
async function background({ hour = 12, target = 'on-premise', change, answer, ...rest } = {}) {
  const core = { answer: { request: null, automatic: false }, reports: [] }
  const place = await world({ ...rest, answer: details => {
    if (details.url.pathname !== '/api/update/stack/report') return answer?.(details)
    core.reports.push(details.body)
    assert.match(details.headers.Authorization, /^Bearer \w{64}$/)
    return core.answer ? json(core.answer) : json({}, 404)
  } })
  const installer = place.create()
  await installer.signIn('en')
  await installer.install(choices[target])
  assert.deepEqual(core.reports.at(-1), { installed: '1.0.0', target, undo: '' })
  const grant = JSON.parse(fs.readFileSync(place.grantFile, 'utf8'))
  fs.writeFileSync(place.grantFile, JSON.stringify({ ...grant, release: await release(place.dir, '1.1.0', { change }) }))
  const clock = { now: new Date(2026, 5, 1, hour) }
  const make = extra => new Agent({ ...place.options(extra), now: () => clock.now })
  const agent = make()
  agent.background.on = true
  for (const list of [place.commands, place.requests, core.reports]) list.length = 0
  return { ...place, core, clock, agent, make, version: () => agent.installer.updateStatus.installed }
}

test('an update that somebody starts in Core runs once and reports each step', async () => {
  const place = await background()
  const { core, agent } = place
  assert.equal(await agent.round(), 'wait')
  assert.deepEqual(core.reports, [{ installed: '1.0.0', target: 'on-premise', undo: '', agent: true, offered: '1.1.0', problem: '', handled: '',
    state: 'idle', step: '' }])
  core.answer.request = { id: 'r1', action: 'update' }
  assert.equal(await agent.round(), 'update')
  assert.equal(place.version(), '1.1.0')
  const steps = core.reports.filter(({ state }) => state === 'updating').map(({ step }) => step).filter(Boolean)
  assert.deepEqual([...new Set(steps)], agent.installer.updateSteps())
  const last = core.reports.at(-1)
  assert.deepEqual([last.installed, last.undo, last.handled, last.state, last.problem], ['1.1.0', '1.0.0', 'r1', 'idle', ''])
  // Also after this computer started again.
  assert.equal(await place.make().round(), 'wait')
  core.answer.request = { id: 'r2', action: 'undo' }
  assert.equal(await place.make().round(), 'undo')
  assert.equal(place.make().installer.updateStatus.installed, '1.0.0')
})

test('automatic updates run at night, only when they are on, and not after somebody went back', async () => {
  const place = await background()
  const { core, agent, clock } = place
  clock.now = new Date(2026, 5, 2, 3)
  assert.equal(await agent.round(), 'wait')
  core.answer.automatic = true
  clock.now = new Date(2026, 5, 2, 12)
  assert.equal(await agent.round(), 'wait')
  clock.now = new Date(2026, 5, 3, 2, 30)
  assert.equal(await agent.round(), 'update')
  assert.equal(place.version(), '1.1.0')
  core.answer.request = { id: 'r1', action: 'undo' }
  assert.equal(await agent.round(), 'undo')
  clock.now = new Date(2026, 5, 4, 3)
  assert.equal(await agent.round(), 'wait')
  assert.equal(place.version(), '1.0.0')
})

test('a version that does not work comes back by itself and is not tried again at night', async () => {
  let broken = false
  const place = await background({ hour: 3, answer: ({ url }) => broken && url.port === '8081' ? json({}, 503) : undefined })
  const { core, agent, clock } = place
  core.answer.automatic = true
  const start = agent.installer.apply.bind(agent.installer)
  agent.installer.apply = (...args) => { broken = true; return start(...args) }
  agent.installer.updates.restore = (restore => function () { broken = false; return restore.call(this) })(agent.installer.updates.restore)
  assert.equal(await agent.round(), 'update')
  assert.equal(core.reports.at(-1).problem, 'updateUndone')
  assert.equal(place.version(), '1.0.0')
  clock.now = new Date(2026, 5, 2, 3)
  assert.equal(await agent.round(), 'wait')
})

test('an update that cannot be taken back or needs a sign-in waits for a person', async () => {
  const change = id => id === 'bots' ? { migrations: [{ tag: 'v2', new_sqlite_classes: ['New'] }] } : {}
  const place = await background({ target: 'cloudflare', change })
  place.core.answer.request = { id: 'r1', action: 'update' }
  assert.equal(await place.agent.round(), 'update')
  assert.equal(place.core.reports.at(-1).problem, 'updateNoUndo')
  const run = async (name, args) => ({ code: 0, stderr: '', stdout: args[0] === 'whoami' ? '{"loggedIn":false}' : '' })
  const signedOut = place.make({ run })
  place.core.answer.request = { id: 'r2', action: 'update' }
  assert.equal(await signedOut.round(), 'update')
  assert.equal(place.core.reports.at(-1).problem, 'agentSignIn')
  assert.equal(place.version(), '1.0.0')
})

test('a stopped update goes back first, also when Core is away or too old', async () => {
  const place = await background()
  await place.agent.installer.update()
  const { store } = place.agent.installer
  store.update({ update: { ...store.state.update, phase: 'running' } })
  place.core.answer = null
  assert.equal(await place.make().round(), 'restore')
  assert.equal(place.make().installer.updateStatus.installed, '1.0.0')
  assert.equal(await place.make().round(), 'wait')
})

test('the program leaves another update alone and ends when it is turned off or replaced', async () => {
  const place = await background()
  const { agent, core } = place
  const lock = agent.installer.store.path('update.lock')
  fs.writeFileSync(lock, String(process.ppid))
  core.answer.request = { id: 'r1', action: 'update' }
  assert.equal(await agent.round(), 'wait')
  assert.equal(core.reports.length, 0)
  fs.rmSync(lock)
  let rounds = 0
  agent.round = async () => { if (++rounds === 2) agent.background.on = false; throw Error('A round may fail') }
  await agent.run()
  assert.equal(rounds, 2)
  assert.equal(core.reports.at(-1).agent, false)
  agent.background.on = true
  agent.round = async () => { rounds++; agent.background.claim(1) }
  await agent.run()
  assert.equal(rounds, 3)
})

for (const [platform, uid] of [['darwin', 501], ['linux', 1000], ['linux', 0], ['win32', undefined]])
  test(`the system starts the program on ${platform}${uid === 0 ? ' as root' : ''} and stops it again`, async () => {
    const place = await background(), home = tempDir()
    const { installer } = place.agent, launched = []
    const file = '/Apps/A & B 100% $HOME/Blasto', args = ['/Apps/cli.js', 'agent']
    const it = new Background(installer, { platform, uid, home, systemDir: path.join(home, 'system'), launch: (...call) => launched.push(call),
      program: () => ({ file, args, window: platform === 'win32' }) })
    it.on = false
    await it.turnOn()
    assert.equal(it.on, true)
    const lines = place.commands.map(({ name, args }) => [name, ...args].join(' '))
    if (platform === 'win32') {
      assert.equal(place.commands[0].args[7], `"${file}" "/Apps/cli.js" "agent"`)
      assert.equal(launched[0][0], file)
      assert.equal('ELECTRON_RUN_AS_NODE' in launched[0][2], false)
    } else if (platform === 'darwin') {
      assert.match(fs.readFileSync(it.service, 'utf8'), /<string>\/Apps\/A &amp; B 100% \$HOME\/Blasto<\/string>/)
      assert.match(lines.at(-1), /^launchctl bootstrap gui\/501 /)
    } else {
      assert.match(fs.readFileSync(it.service, 'utf8'), /^ExecStart="\/Apps\/A & B 100%% \$\$HOME\/Blasto" "\/Apps\/cli.js" "agent"$/m)
      assert.equal(it.service.startsWith(path.join(home, uid ? '.config' : 'system')), true)
      assert.equal(lines.includes('loginctl enable-linger'), uid !== 0)
      assert.equal(lines[0], uid ? 'systemctl --user daemon-reload' : 'systemctl daemon-reload')
    }
    await it.turnOff()
    assert.equal(it.on, false)
    if (platform !== 'win32') assert.equal(fs.existsSync(it.service), false)
  })

test('it turns on only with a finished install, and stays off when the system refuses', async () => {
  const empty = (await world()).create()
  await assert.rejects(new Background(empty, { platform: 'linux' }).turnOn(), code('nothingInstalled'))
  const place = await background()
  const it = new Background(place.agent.installer, { platform: 'linux', uid: 1000, home: tempDir() })
  it.run = async () => { throw new Stop('toolFailed') }
  await assert.rejects(it.turnOn(), code('agentFailed'))
  assert.equal(it.on, false)
})

test('a look for a release that failed is repeated after ten minutes, and one that worked after six hours', async () => {
  const { agent, clock } = await background()
  let looks = 0, offline = true
  const check = agent.installer.checkUpdate.bind(agent.installer)
  agent.installer.checkUpdate = async () => {
    looks++
    if (offline) throw Object.assign(Error('fetch failed'))
    return check()
  }
  const after = async minutes => { clock.now = new Date(clock.now.getTime() + minutes * 60000); await agent.round(); return looks }
  assert.equal(await after(0), 1)
  assert.equal(await after(5), 1)
  offline = false
  assert.equal(await after(5), 2)
  assert.equal(agent.memory.offered, '1.1.0')
  assert.equal(await after(350), 2)
  assert.equal(await after(10), 3)
})

test('a request that arrives during an interrupted update runs after the way back', async () => {
  const place = await background()
  await place.agent.installer.update()
  const { store } = place.agent.installer
  store.update({ update: { ...store.state.update, phase: 'running' } })
  place.core.answer.request = { id: 'r1', action: 'update' }
  const agent = place.make()
  assert.equal(await agent.round(), 'restore')
  assert.equal(place.core.reports.at(-1).handled, '')
  assert.equal(await agent.round(), 'update')
  assert.deepEqual([place.version(), place.core.reports.at(-1).handled], ['1.1.0', 'r1'])
  // Somebody who asked to go back already has that.
  store.reload()
  store.update({ update: { ...store.state.update, phase: 'running' } })
  place.core.answer.request = { id: 'r2', action: 'undo' }
  assert.equal(await agent.round(), 'restore')
  assert.equal(place.core.reports.at(-1).handled, 'r2')
  assert.equal(await agent.round(), 'wait')
})

test('an automatic update never installs a newer release that somebody went back from, also when an older one was on offer', async () => {
  const place = await background()
  const { agent, core, clock } = place
  await agent.round()
  assert.equal(agent.memory.offered, '1.1.0')
  const grant = JSON.parse(fs.readFileSync(place.grantFile, 'utf8'))
  fs.writeFileSync(place.grantFile, JSON.stringify({ ...grant, release: await release(place.dir, '1.2.0') }))
  await place.create().update()
  await place.create().undo()
  agent.background.keep({ look: clock.now.getTime() + 30 * 3600000 })
  clock.now = new Date(2026, 5, 2, 3)
  core.answer.automatic = true
  await agent.round()
  assert.equal(place.version(), '1.0.0')
  assert.deepEqual([core.reports.at(-1).problem, agent.memory.offered], ['', '1.2.0'])
  // A person may still ask for it.
  core.answer.request = { id: 'r1', action: 'update' }
  assert.equal(await agent.round(), 'update')
  assert.equal(place.version(), '1.2.0')
})

test('Core hears that a look for a release needs a person, until one works again', async () => {
  const { agent, core, clock } = await background()
  const check = agent.installer.checkUpdate
  const fail = code => async () => { throw new Stop(code) }
  const next = async () => { clock.now = new Date(clock.now.getTime() + 11 * 60000); await agent.round(); return core.reports.at(-1).problem }
  agent.installer.checkUpdate = fail('licenseRefused')
  assert.equal(await next(), 'agentSignIn')
  agent.installer.checkUpdate = fail('accountOffline')
  assert.equal(await next(), '')
  agent.installer.checkUpdate = fail('licenseRefused')
  assert.equal(await next(), 'agentSignIn')
  agent.installer.checkUpdate = check
  assert.equal(await next(), '')
})

test('progress that the program saves never turns updates from Core on again', async () => {
  const { agent } = await background()
  const { read } = agent.background
  agent.background.read = function () { const values = read.call(this); this.on = false; return values }
  agent.background.keep({ offered: '1.1.0' })
  assert.equal(agent.background.on, false)
})
