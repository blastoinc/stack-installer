const { ask, write, constants } = require('../blasto-runtime')
const { Installer } = require('./index')
const { Background } = require('./background')
const { Stop } = require('./stop')

const { reportSeconds, releaseSeconds } = constants()
const hour = 3600000

/**
 * Runs in the background on the computer that installed the stack, when its owner turned that on. It asks Core what to do and
 * never listens for connections. blasto/agent.blasto decides, and an update runs exactly as it does in the app.
 */
class Agent {
  constructor(options = {}) {
    const { now = () => new Date(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = options
    Object.assign(this, { now, sleep, state: 'idle', step: '' })
    // Nobody looks at this program. Whatever needs a person ends the attempt, and Core shows what to do.
    const person = () => { throw new Stop('agentSignIn') }
    this.installer = new Installer({ ...options, now, ui: {
      browser: person, choose: person, confirm: async () => false,
      step: (id, status) => {
        if (status !== 'active') return
        this.step = id
        this.report()
      },
    } })
    this.background = new Background(this.installer)
  }

  /** What this program remembers between restarts. */
  get memory() { return this.background.read() }

  async report() {
    const { offered = '', problem = '', handled = '' } = this.memory
    return this.installer.tellCore({ agent: true, offered, problem, handled, state: this.state, step: this.step })
  }

  /** Looks for a release a few times a day, or when somebody asks. */
  async look(asked) {
    const { checked = 0 } = this.memory
    if (!asked && this.now() - checked < releaseSeconds * 1000) return
    this.background.keep({ checked: this.now().getTime() })
    const { offered } = await this.installer.checkUpdate()
    this.background.keep({ offered })
  }

  /** One round. Returns what was done. */
  async round() {
    const { installer, background } = this
    installer.store.reload()
    const status = installer.updateStatus
    if (!status || installer.updates.elsewhere) return 'wait'
    if (!status.interrupted) await this.look(false).catch(error => this.note(error))
    const { request, automatic } = await this.report() ?? {}
    const { offered = '', refused = '', handled = '', tried = 0 } = this.memory
    const { update } = installer.store.state
    const id = String(request?.id ?? '')
    const action = write('judge.agent', {
      interrupted: status.interrupted, request: id ? String(request.action) : '', handled: !id || id === handled, undo: Boolean(status.undo),
      newer: offered !== '' && installer.updates.order(status.installed, offered) === 'newer', automatic: automatic === true, offered,
      // Nobody who went back to an older version wants the newer one again the next night.
      refused: update?.phase === 'undone' && update.to === offered ? offered : refused,
      rested: this.now() - tried >= hour, hour: this.now().getHours(),
    })
    if (action === 'wait') return action
    // Kept before the work starts, so that a request never runs twice.
    background.keep({ ...(id && { handled: id }), problem: '', ...(action === 'update' && { tried: this.now().getTime() }) })
    this.state = { restore: 'undoing', undo: 'undoing', update: 'updating' }[action] ?? 'checking'
    installer.resume()
    try {
      if (action === 'check') await this.look(true)
      else if (action === 'update') await installer.update()
      else await installer.undo()
    } catch (error) {
      const problem = this.note(error)
      background.keep({ problem, ...(ask('text.versionRefused', problem) && { refused: offered }) })
    }
    this.state = 'idle'
    this.step = ''
    await this.report()
    return action
  }

  note(error) {
    this.installer.log(error.name === 'Stop' ? 'Background: ' + error.code : error.stack)
    return write('text.agentProblem', error.name === 'Stop' ? error.code : 'failed')
  }

  /** Works until somebody turns it off or `stopped` says so. */
  async run(stopped = () => false) {
    // A second copy, for example after the app was installed again, takes over from the first one.
    const { pid } = process
    this.background.keep({ pid })
    while (!stopped() && this.memory.on && this.memory.pid === pid) {
      // A round that fails must not end the program, because then nobody could update from Core any more.
      try { await this.round() } catch (error) { this.note(error) }
      await this.sleep(reportSeconds * 1000)
    }
    if (!this.memory.on) await this.installer.tellCore({ agent: false })
  }
}

module.exports = { Agent }
