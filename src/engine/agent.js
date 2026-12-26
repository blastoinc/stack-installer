const { ask, write, constants } = require('../blasto-runtime')
const { Installer } = require('./index')
const { Background } = require('./background')

const { reportSeconds, releaseSeconds, retrySeconds } = constants()
const hour = 3600000
const skipped = Symbol('skipped')

/**
 * Runs in the background on the computer that installed the stack, when its owner turned that on. It asks Core what to do and
 * never listens for connections. blasto/agent.blasto decides, and an update runs exactly as it does in the app.
 */
class Agent {
  constructor(options = {}) {
    const { now = () => new Date(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = options
    Object.assign(this, { now, sleep, state: 'idle', step: '' })
    // Nobody looks at this program. Whatever needs a person ends the attempt, and Core shows what to do.
    const person = () => ask('text.agentStop', 'person')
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
    const { offered = '', problem = '', lookProblem = '', handled = '' } = this.memory
    return this.installer.tellCore({ agent: true, offered, problem: problem || lookProblem, handled, state: this.state, step: this.step })
  }

  /** Looks for a release a few times a day, or when somebody asks. */
  async look(asked) {
    const { look = 0 } = this.memory
    if (!asked && this.now() < look) return
    const later = seconds => this.now().getTime() + seconds * 1000
    this.background.keep({ look: later(retrySeconds) })
    try {
      const { offered } = await this.installer.checkUpdate()
      this.background.keep({ look: later(releaseSeconds), offered, lookProblem: '' })
    } catch (error) {
      this.background.keep({ lookProblem: write('text.lookProblem', this.code(error)) })
      throw error
    }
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
    const facts = offered => ({
      interrupted: status.interrupted, request: id ? String(request.action) : '', handled: !id || id === handled, undo: Boolean(status.undo),
      newer: offered !== '' && installer.updates.order(status.installed, offered) === 'newer', automatic: automatic === true, offered,
      refused, takenBack: update?.phase === 'undone' ? String(update.to ?? '') : '',
      rested: this.now() - tried >= hour, hour: this.now().getHours(),
    })
    const { action, done } = ask('judge.agent', facts(offered))
    if (action === 'wait') return action
    // Kept before the work starts, so that a request never runs twice.
    background.keep({ ...(id && done && { handled: id }), problem: '', ...(action === 'update' && { tried: this.now().getTime() }) })
    this.state = { restore: 'undoing', undo: 'undoing', update: 'updating' }[action] ?? 'checking'
    installer.resume()
    try {
      if (action === 'check') await this.look(true)
      else if (action === 'update') await installer.update({ accept: version => {
        // A newer release can be out since the last look. Nobody asked for that one, so the rules apply to it as well.
        const known = facts(version)
        background.keep({ offered: version })
        if (known.handled && ask('judge.agent', known).action !== 'update') throw skipped
      } })
      else await installer.undo()
    } catch (error) {
      const problem = error === skipped ? '' : this.note(error)
      background.keep({ problem, ...(ask('text.versionRefused', problem) && { refused: this.memory.offered }) })
    }
    this.state = 'idle'
    this.step = ''
    await this.report()
    return action
  }

  note(error) {
    this.installer.log(error.name === 'Stop' ? 'Background: ' + error.code : error.stack)
    return write('text.agentProblem', this.code(error))
  }

  code(error) { return error.name === 'Stop' ? error.code : 'failed' }

  /** Works until somebody turns it off or `stopped` says so. */
  async run(stopped = () => false) {
    const { background } = this, { pid } = process
    background.claim(pid)
    while (!stopped() && background.on && background.owns(pid)) {
      // A round that fails must not end the program, because then nobody could update from Core any more.
      try { await this.round() } catch (error) { this.note(error) }
      await this.sleep(reportSeconds * 1000)
    }
    if (!background.on) await this.installer.tellCore({ agent: false })
  }
}

module.exports = { Agent }
