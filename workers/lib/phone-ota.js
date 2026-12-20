const { performance } = require('perf_hooks')
const fs = require('fs')
const path = require('path')

const REJECTED = 'capy-rejected'
const MAX_VERSION = 64

function manifestPath(updater, host) {
  if (!updater.next) return null
  return path.join(updater.next, 'by-arch', host, 'app', updater.name, 'package.json')
}

async function manifestReady(updater, host, { timeout = 10000, interval = 100 } = {}) {
  const file = manifestPath(updater, host)
  if (file === null) return false
  const until = performance.now() + timeout
  while (!(await exists(file))) {
    if (performance.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return true
}

async function rejectedVersion(dir) {
  let text
  try {
    text = await fs.promises.readFile(path.join(dir, 'pear-runtime', 'ota', REJECTED), 'utf8')
  } catch {
    return null
  }
  const version = text.trim()
  return version.length > 0 && version.length <= MAX_VERSION ? version : null
}

async function skipRejected(updater, dir) {
  const rejected = await rejectedVersion(dir)
  if (rejected === null) return false
  try {
    await updater.drive.update()
    const buffer = await updater.drive.get('/package.json')
    return buffer !== null && JSON.parse(buffer).version === rejected
  } catch {
    return false
  }
}

function exists(file) {
  return fs.promises.stat(file).then(
    () => true,
    () => false
  )
}

module.exports = { REJECTED, manifestPath, manifestReady, rejectedVersion, skipRejected }
