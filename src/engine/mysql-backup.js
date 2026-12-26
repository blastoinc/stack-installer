const fs = require('node:fs')
const readline = require('node:readline')
const zlib = require('node:zlib')
const { ask, constants } = require('../blasto-runtime')

const { apps } = constants()
const rowsPerRead = 200
const bytesPerWrite = 1 << 20
const quoted = name => '`' + String(name).replaceAll('`', '``') + '`'

// Copies the tables of the apps out of a MySQL database and back. Every value travels as hex, so that text, numbers and
// binary keys come back exactly as they were. Tables of other programs in the same database are never read or changed.

/** Columns that MySQL calculates itself cannot be written. A column that only has a calculated default can. */
async function describe(connection, table) {
  const [columns] = await connection.query('SELECT column_name AS name, data_type AS type FROM information_schema.columns ' +
    "WHERE table_schema = DATABASE() AND table_name = ? AND generation_expression = '' ORDER BY ordinal_position", [table])
  const [keys] = await connection.query('SELECT column_name AS name FROM information_schema.key_column_usage ' +
    "WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = 'PRIMARY' ORDER BY ordinal_position", [table])
  return { columns, keys: keys.map(({ name }) => name) }
}

const append = (file, line) => fs.appendFileSync(file, zlib.gzipSync(JSON.stringify(line) + '\n'), { mode: 0o600 })

/** Reads the tables of each app in one transaction, so that an app never gets back half of a change. */
async function dumpMysql(connection, file) {
  fs.writeFileSync(file, '', { mode: 0o600 })
  const [found] = await connection.query('SELECT table_name AS name FROM information_schema.tables ' +
    "WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'")
  const names = found.map(({ name }) => name)
  for (const { id } of apps) {
    const tables = ask('judge.appTables', { name: id, items: names })
    if (!tables.length) continue
    await connection.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
    try {
      for (const table of tables) {
        const { columns, keys } = await describe(connection, table)
        append(file, { app: id, table, columns })
        // MySQL shortens a FLOAT when it becomes text. As a DOUBLE it keeps every digit.
        const list = columns.map(({ name, type }) => `HEX(CAST(${type === 'float' ? `(${quoted(name)} + 0E0)` : quoted(name)} AS BINARY))`).join(', ')
        const order = (keys.length ? keys : columns.map(({ name }) => name)).map(quoted).join(', ')
        for (let start = 0; ; start += rowsPerRead) {
          const [rows] = await connection.query({ sql: `SELECT ${list} FROM ${quoted(table)} ORDER BY ${order} LIMIT ${rowsPerRead} OFFSET ${start}`,
            rowsAsArray: true })
          if (rows.length) append(file, { rows })
          if (rows.length < rowsPerRead) break
        }
      }
    } finally { await connection.query('COMMIT') }
    append(file, { end: id })
  }
}

/** Puts the saved rows back, one transaction for each app. Columns that a newer version added keep their default. */
async function restoreMysql(connection, file) {
  const unpacked = zlib.createGunzip()
  // pipe() keeps read errors to itself.
  fs.createReadStream(file).on('error', error => unpacked.destroy(error)).pipe(unpacked)
  const lines = readline.createInterface({ input: unpacked, crlfDelay: Infinity })
  let table, insert, values
  let open = false, batch = [], size = 0
  const flush = async () => {
    if (batch.length) await connection.query(insert + batch.map(() => values).join(', '), batch.flat())
    batch = []
    size = 0
  }
  try {
    for await (const line of lines) {
      const entry = JSON.parse(line)
      if (entry.table) {
        await flush()
        if (!open) await connection.query('START TRANSACTION')
        open = true
        table = quoted(entry.table)
        // JSON columns do not take binary text. Everything else keeps the bytes of its own character set.
        values = '(' + entry.columns.map(({ type }) => type === 'json' ? 'CONVERT(UNHEX(?) USING utf8mb4)' : 'UNHEX(?)').join(', ') + ')'
        insert = `INSERT INTO ${table} (${entry.columns.map(({ name }) => quoted(name)).join(', ')}) VALUES `
        await connection.query('DELETE FROM ' + table)
      }
      for (const row of entry.rows ?? []) {
        batch.push(row)
        size += row.reduce((sum, value) => sum + (value?.length ?? 0), 0)
        if (size > bytesPerWrite || batch.length === rowsPerRead) await flush()
      }
      if (entry.end) {
        await flush()
        await connection.query('COMMIT')
        open = false
      }
    }
    // A file that stops in the middle of an app must not leave half of it behind.
    if (open) throw Error('The backup is incomplete')
  } catch (error) {
    if (open) await connection.query('ROLLBACK').catch(() => {})
    throw error
  }
}

module.exports = { dumpMysql, restoreMysql }
