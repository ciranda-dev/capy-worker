const path = require('path')
const { failure } = require('./updates-guard')

const DISK_ENTRIES = 20000 // files counted in the download's folder, at most

const READ_MS = 30 * 1000 // reading the drive's package.json

const CHAIN_CHECK_MS = 20 * 1000 // how long it waits for the drive's newest version
const CHAIN_DOWNLOAD_MS = 10 * 60 * 1000 // and for that version to download

function peersOf(core) {
  return core.peers?.length || 0
}

// Whether a peer said it has more of the drive than this store (the replicator's own view of
// each peer, as lib/stall.js reads it): the rest comes as an append. Only peers that said their
// length, on the same fork, count
function ahead(core) {
  for (const peer of core.peers || []) {
    if (!peer || peer.remoteSynced === false) continue
    if (peer.remoteFork === core.fork && peer.remoteLength > core.length) return true
  }
  return false
}

// Whether a peer that said its length has at least what this store has (so, once none has more,
// this is the newest the peers know). A peer whose length isn't known counts, so a Hypercore that
// says it otherwise never holds an update back for good
function confirms(core) {
  for (const peer of core.peers || []) {
    if (!peer || peer.remoteSynced === false) continue
    if (typeof peer.remoteLength !== 'number') return true
    if (peer.remoteFork === core.fork && peer.remoteLength >= core.length) return true
  }
  return false
}

// Its sessions closed: a block it waits for, it stops waiting for (hypercore rejects a closed
// session's requests), so its check ends and its mirror lets go of the folder
async function retire(updater) {
  const drive = updater.drive
  const sessions = [updater.checkout, drive.blobs?.core, drive.db]
  await Promise.allSettled(sessions.filter(Boolean).map((s) => s.close()))
}

// The update's blocks this store holds, cleared: the next download fetches them all again
async function clearDownload(updater, host, name) {
  const drive = updater.drive
  const prefix = `/by-arch/${host}/app/${name}`
  await drive.clear(prefix) // the AppImage or the MSIX: one file
  for await (const entry of drive.list(prefix)) await drive.clear(entry.key) // a macOS bundle
}

// The bytes in the folder the download writes, so a mirror that copies from blocks the store
// already had (nothing downloaded) still counts as moving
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
