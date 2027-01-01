const fs = require('node:fs')
const readline = require('node:readline')
const zlib = require('node:zlib')
const { ask, constants } = require('../blasto-runtime')

const { apps } = constants()
const managed = app => ask('judge.managed', { items: [app] }).length > 0
const rowsPerRead = 200
const bytesPerWrite = 1 << 20
const quoted = name => '`' + String(name).replaceAll('`', '``') + '`'

// Copies the tables of the apps out of a MySQL database and back, each with its definition. Every value travels as hex, so that text, numbers and
// binary keys come back exactly as they were. Tables of other programs in the same database are never read or changed.

/** Columns that MySQL calculates itself cannot be written. A column that only has a calculated default can. */
async function describe(connection, table) {
  const [columns] = await connection.query('SELECT column_name AS name, data_type AS type FROM information_schema.columns ' +
    "WHERE table_schema = DATABASE() AND table_name = ? AND generation_expression = '' ORDER BY ordinal_position", [table])
  const [keys] = await connection.query('SELECT column_name AS name FROM information_schema.key_column_usage ' +
    "WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = 'PRIMARY' ORDER BY ordinal_position", [table])
  return { columns, keys: keys.map(({ name }) => name) }
}

/** How MySQL would create the table again. The next number of a table is no part of that, because it changes with every row. */
async function definition(connection, table) {
  const [[row]] = await connection.query('SHOW CREATE TABLE ' + quoted(table))
  return row['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '')
}

const append = (file, line) => fs.appendFileSync(file, zlib.gzipSync(JSON.stringify(line) + '\n'), { mode: 0o600 })

const bytes = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob'])
const texts = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'])
/** How to read a key so that it can be sent back as it is. Numbers and dates travel as text and MySQL converts them. */
const readable = ({ name, type }) => bytes.has(type) || texts.has(type) ? quoted(name) : `CAST(${quoted(name)} AS CHAR)`

/** The rows after the given key, in the order of the primary key. MySQL finds the start in the index instead of counting. */
function after(keys, last) {
  const parts = keys.map((key, at) => '(' + [...keys.slice(0, at).map(({ name }) => quoted(name) + ' = ?'), quoted(key.name) + ' > ?'].join(' AND ') + ')')
  return { where: ' WHERE ' + parts.join(' OR '), values: keys.flatMap((key, at) => last.slice(0, at + 1)) }
}

/** Reads a table in steps, because a hosted database limits how much one query may return. */
async function* read(connection, table, columns, keys, list) {
  const key = keys.map(name => columns.find(column => column.name === name))
  const order = (key.length ? keys : columns.map(({ name }) => name)).map(quoted).join(', ')
  const fields = [list, ...key.map(readable)].join(', ')
  for (let start = 0, last; ; start += rowsPerRead) {
    const { where, values } = last ? after(key, last) : { where: '', values: [] }
    const [rows] = await connection.query({ rowsAsArray: true,
      sql: `SELECT ${fields} FROM ${quoted(table)}${where} ORDER BY ${order} LIMIT ${rowsPerRead}` + (key.length || !start ? '' : ` OFFSET ${start}`) }, values)
    if (key.length && rows.length) last = rows.at(-1).slice(columns.length)
    if (rows.length) yield rows.map(row => row.slice(0, columns.length))
    if (rows.length < rowsPerRead) return
  }
}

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
        append(file, { app: id, table, columns, create: await definition(connection, table) })
        // MySQL shortens a FLOAT when it becomes text. As a DOUBLE it keeps every digit.
        const list = columns.map(({ name, type }) => `HEX(CAST(${type === 'float' ? `(${quoted(name)} + 0E0)` : quoted(name)} AS BINARY))`).join(', ')
        for await (const rows of read(connection, table, columns, keys, list)) append(file, { rows })
      }
    } finally { await connection.query('COMMIT') }
    append(file, { end: id })
  }
}

function linesOf(file) {
  const unpacked = zlib.createGunzip()
  // pipe() keeps read errors to itself.
  fs.createReadStream(file).on('error', error => unpacked.destroy(error)).pipe(unpacked)
  return readline.createInterface({ input: unpacked, crlfDelay: Infinity })
}

/** Reads a copy to its end and returns its tables. A file that stops early must not change anything. An earlier installer also
 * copied parts that are left alone now. Their tables stay as they are. */
async function tablesIn(file) {
  const tables = []
  let open = false
  for await (const line of linesOf(file)) {
    const { app, table, create, end } = JSON.parse(line)
    if (table && managed(app)) tables.push({ table, create })
    open = !end
  }
  if (open) throw Error('The backup is incomplete')
  return tables
}

/** Tables that a newer version changed, renamed or removed get their old definition back, without rows. */
async function restoreDefinitions(connection, tables) {
  const changed = []
  for (const { table, create } of tables) {
    const now = await definition(connection, table).catch(error => {
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error
    })
    if (now !== create) changed.push({ table, create })
  }
  if (!changed.length) return
  await connection.query('SET SESSION foreign_key_checks = 0')
  try {
    for (const { table, create } of changed) {
      await connection.query('DROP TABLE IF EXISTS ' + quoted(table))
      await connection.query(create)
    }
  } finally { await connection.query('SET SESSION foreign_key_checks = 1') }
}

/**
 * Puts the saved tables back, the rows in one transaction for each app. MySQL cannot take back a changed definition, so a
 * restore that stops in the middle has to run again.
 */
async function restoreMysql(connection, file) {
  await restoreDefinitions(connection, await tablesIn(file))
  const lines = linesOf(file)
  let table, insert, values
  let open = false, skip = false, batch = [], size = 0
  const flush = async () => {
    if (batch.length) await connection.query(insert + batch.map(() => values).join(', '), batch.flat())
    batch = []
    size = 0
  }
  try {
    for await (const line of lines) {
      const entry = JSON.parse(line)
      if (entry.app) skip = !managed(entry.app)
      if (skip) continue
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
  } catch (error) {
    if (open) await connection.query('ROLLBACK').catch(() => {})
    throw error
  }
}

module.exports = { dumpMysql, restoreMysql }
