// CI requires Docker. Local runs can still exercise Wrangler and signing without it.
const { spawnSync } = require('node:child_process')
const missing = !process.env.CI && spawnSync('docker', ['--version']).error?.code === 'ENOENT'
module.exports = { skip: missing ? 'Docker is not installed' : false }
