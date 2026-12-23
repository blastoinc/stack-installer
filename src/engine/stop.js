// An expected problem with a message in the locale catalogs under "error.<code>".
class Stop extends Error {
  constructor(code, vars = {}) {
    super(code)
    this.name = 'Stop'
    this.code = code
    this.vars = vars
  }
}
module.exports = { Stop }
