const fs = require('node:fs')
const path = require('node:path')
const { Stop } = require('./engine/stop')

// The rules of the installer are written in Blasto (blasto/main.blasto) and compiled to this module.
// It has no access to files, the network, the clock or the environment. JavaScript does that work and asks it for decisions.
const file = path.join(__dirname, '../generated/blasto/program.wasm') // The same distance from src and from dist-app.
const finished = Symbol('finished')
let program

/** Runs one operation in a fresh instance and returns its text. Values stay in memory and never become process arguments. */
function run(op, input = '') {
  program ??= new WebAssembly.Module(fs.readFileSync(file))
  const args = ['blasto', op, input].map(value => Buffer.from(value + '\0'))
  if (args.some(value => value.indexOf(0) !== value.length - 1)) throw Error('Blasto input contains a null character')
  const chunks = []
  let memory
  const view = () => new DataView(memory.buffer)
  const counts = (list, count, size) => {
    view().setUint32(count, list.length, true)
    view().setUint32(size, list.reduce((sum, value) => sum + value.length, 0), true)
    return 0
  }
  const wasi = {
    args_sizes_get: (count, size) => counts(args, count, size),
    args_get(pointers, buffer) {
      for (const [index, value] of args.entries()) {
        view().setUint32(pointers + index * 4, buffer, true)
        new Uint8Array(memory.buffer).set(value, buffer)
        buffer += value.length
      }
      return 0
    },
    environ_sizes_get: (count, size) => counts([], count, size),
    environ_get: () => 0,
    clock_time_get(id, precision, result) {
      view().setBigUint64(result, 0n, true)
      return 0
    },
    fd_write(fd, vectors, count, written) {
      let total = 0
      for (let index = 0; index < count; index++) {
        const start = view().getUint32(vectors + index * 8, true), length = view().getUint32(vectors + index * 8 + 4, true)
        if (fd === 1) chunks.push(Buffer.from(memory.buffer.slice(start, start + length)))
        total += length
      }
      view().setUint32(written, total, true)
      return 0
    },
    proc_exit(code) { throw code ? Error(`Blasto operation ${op} failed`) : finished },
  }
  const { exports } = new WebAssembly.Instance(program, { wasi_snapshot_preview1: wasi })
  memory = exports.memory
  try { exports._start() } catch (error) {
    // Error texts may reach the log, so they never contain the input.
    if (error !== finished) throw Error(`Blasto operation ${op} failed`)
  }
  const output = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  if (!output.endsWith('\n')) throw Error(`Blasto operation ${op} is unknown`)
  return output.slice(0, -1)
}

const encode = input => typeof input === 'string' ? input : JSON.stringify(input)

/** Asks for a JSON answer. An expected problem becomes a Stop error, with `vars` or the rest of the answer for its sentence. */
function ask(op, input, vars) {
  const answer = JSON.parse(run(op, encode(input)))
  if (answer?.problem) {
    const { problem, ...details } = answer
    throw new Stop(problem, vars ?? details)
  }
  return answer
}

/** Asks for a file or a sentence. */
const write = (op, input) => run(op, encode(input))

/** Blasto takes only text here. Missing values are left out, or become empty when their names are given. */
function strings(values, names) {
  const entries = names ? names.map(name => [name, values?.[name] ?? '']) : Object.entries(values ?? {})
  return Object.fromEntries(entries.filter(([, value]) => value != null).map(([name, value]) => [name, String(value)]))
}

/** A whole number as text. Anything else becomes a text that no rule accepts. */
const whole = value => Number.isInteger(Number(value)) ? String(Number(value)) : 'invalid'

let known
/** The fixed values of the installer, read once. */
const constants = () => known ??= ask('constants')

module.exports = { ask, write, strings, whole, constants }
