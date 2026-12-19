const path = require('path')
const { failure } = require('./updates-guard')

const DISK_ENTRIES = 20000

const READ_MS = 30 * 1000

const CHAIN_CHECK_MS = 20 * 1000
const CHAIN_DOWNLOAD_MS = 10 * 60 * 1000

function peersOf(core) {
  return core.peers?.length || 0
}

function ahead(core) {
  for (const peer of core.peers || []) {
    if (!peer || peer.remoteSynced === false) continue
    if (peer.remoteFork === core.fork && peer.remoteLength > core.length) return true
  }
  return false
}

function confirms(core) {
  for (const peer of core.peers || []) {
    if (!peer || peer.remoteSynced === false) continue
    if (typeof peer.remoteLength !== 'number') return true
    if (peer.remoteFork === core.fork && peer.remoteLength >= core.length) return true
  }
  return false
}

async function retire(updater) {
  const drive = updater.drive
  const sessions = [updater.checkout, drive.blobs?.core, drive.db]
  await Promise.allSettled(sessions.filter(Boolean).map((s) => s.close()))
}

async function clearDownload(updater, host, name) {
  const drive = updater.drive
  const prefix = `/by-arch/${host}/app/${name}`
  await drive.clear(prefix)
  for await (const entry of drive.list(prefix)) await drive.clear(entry.key)
}

async function diskBytes(fsp, dir) {
  let total = 0
  let seen = 0
  const walk = async (at) => {
    let names = null
    try {
      names = await fsp.readdir(at)
    } catch {
      return
    }
    for (const name of names) {
      if (++seen > DISK_ENTRIES) return
      const file = path.join(at, name)
      try {
        const st = await fsp.lstat(file)
        if (st.isDirectory()) await walk(file)
        else total += st.size
      } catch {}
    }
  }
  await walk(dir)
  return total
}

function within(promise, ms, timers) {
  let timer = null
  const late = new Promise((resolve, reject) => {
    timer = timers.setTimeout(() => reject(failure('timeout')), ms)
  })
  return Promise.race([promise, late]).finally(() => timers.clearTimeout(timer))
}

module.exports = {
  READ_MS,
  peersOf,
  ahead,
  confirms,
  within,
  CHAIN_CHECK_MS,
  CHAIN_DOWNLOAD_MS,
  retire,
  clearDownload,
  diskBytes
}
