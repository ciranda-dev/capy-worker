const fs = require('fs')
const path = require('path')

const GUARD = 'update-guard.json'
const BACKOFF = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000]
const BOOT_MS = 60 * 1000 // a new version's worker says it booted within this, or it failed
const BOOT_TRIES = 2 // launches in a row that may fail before the previous version comes back

const noop = () => {}

// Whether version a is newer than b: x.y.z, and a release is newer than its own prereleases
function newer(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = String(v || '0.0.0')
      .replace(/^v/, '')
      .split('-')
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0)
    if (d !== 0) return d > 0
  }
  if (x.pre === y.pre) return false
  if (!x.pre) return true
  if (!y.pre) return false
  return x.pre > y.pre
}

function backoff(failures) {
  return BACKOFF[Math.min(Math.max(failures, 1), BACKOFF.length) - 1]
}

function failureOf(err) {
  const code = err?.code || ''
  const text = String(err?.message || err || '')
  let reason = 'unknown'
  if (err?.reason) reason = err.reason
  else if (code === 'EROFS') reason = 'read-only'
  else if (code === 'EACCES' || code === 'EPERM') reason = 'permission'
  else if (code === 'EXDEV') reason = 'other-disk'
  else if (code === 'ENOSPC' || /0x80070070/i.test(text)) reason = 'disk-full'
  else if (code === 'ENOENT') reason = 'damaged'
  else if (/0x800B01(09|0A|11)|not trusted|untrusted/i.test(text)) reason = 'untrusted'
  else if (/0x80073CFF|sideload|developer mode/i.test(text)) reason = 'sideloading-off'
  return { reason, message: text.slice(0, 300) }
}

function failure(reason, message = reason) {
  const err = new Error(message)
  err.reason = reason
  return err
}

// The staged build is whole: a macOS bundle with its executable and an Info.plist of the new
// version, a non-empty AppImage (marked executable here, so the swapped-in file opens), an MSIX
async function checksOut({ fsp = fs.promises, platform, staged, version, executable }) {
  try {
    if (platform === 'darwin') {
      const plist = await fsp.readFile(path.join(staged, 'Contents', 'Info.plist'), 'utf8')
      if (version && plistVersion(plist) !== version) return false
      await fsp.access(path.join(staged, 'Contents', 'MacOS', executable))
      return true
    }
    const st = await fsp.stat(staged)
    if (!st.isFile() || st.size === 0) return false
    if (platform === 'linux') await fsp.chmod(staged, st.mode | 0o755)
    return true
  } catch {
    return false
  }
}

function plistVersion(text) {
  const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(
    String(text)
  )
  return match ? match[1].trim() : null
}

// A copy of the app as it is, kept until the new version has booted: on macOS a clone of the
// bundle (APFS shares the blocks, so it takes no room), on Linux a second name for the AppImage
// (the swap moves the old file's name, not the file). Windows keeps nothing (null)
async function keepPrevious({ fsp = fs.promises, platform, app, previous }) {
  if (platform !== 'darwin' && platform !== 'linux') return null
  await fsp.rm(previous, { recursive: true, force: true })
  await fsp.mkdir(path.dirname(previous), { recursive: true })
  if (platform === 'linux') await fsp.link(app, previous)
  else await clone(fsp, app, previous)
  return previous
}

async function clone(fsp, from, to) {
  const st = await fsp.lstat(from)
  if (st.isSymbolicLink()) return fsp.symlink(await fsp.readlink(from), to)
  if (st.isDirectory()) {
    await fsp.mkdir(to, { mode: st.mode })
    for (const name of await fsp.readdir(from)) {
      await clone(fsp, path.join(from, name), path.join(to, name))
    }
    return
  }
  await fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE)
  await fsp.chmod(to, st.mode)
}

// The previous app back in the app's place, and the one that didn't start out of the way. A file
// (the AppImage) is replaced in one rename; a bundle takes two, undone if the second fails
async function rollback({ fsp = fs.promises, platform, app, previous, aside }) {
  if (!previous || !(await exists(fsp, previous))) throw failure('no-previous')
  if (platform === 'linux') return fsp.rename(previous, app)
  await fsp.rm(aside, { recursive: true, force: true })
  await fsp.mkdir(path.dirname(aside), { recursive: true })
  await fsp.rename(app, aside)
  try {
    await fsp.rename(previous, app)
  } catch (err) {
    await fsp.rename(aside, app)
    throw err
  }
  await fsp.rm(aside, { recursive: true, force: true }).catch(noop)
}

// record: { status: 'trial' | 'good' | 'rolled-back', version, from, previous, failures,
// launching, at, reported }. 'trial' is written by the worker that applied the update; each
// launch of that version is counted until its worker says it booted
function onLaunch(record, { version, now = Date.now() }) {
  if (!record) return { action: 'none', record: null }
  if (record.status === 'trial') {
    // The swap didn't land, or someone put another version there: nothing to watch
    if (record.version !== version) return { action: 'clear', record: null }
    // A launch that never said booted nor failed died with the app (a crash, a forced quit)
    const failures = (record.failures || 0) + (record.launching ? 1 : 0)
    if (failures >= BOOT_TRIES) {
      return { action: 'rollback', record: { ...record, failures, launching: false, at: now } }
    }
    return { action: 'try', record: { ...record, failures, launching: true, at: now } }
  }
  if (record.status === 'rolled-back' && !record.reported && record.from === version) {
    return { action: 'report', record: { ...record, reported: true } }
  }
  return { action: 'none', record }
}

function onBooted(record, { version, now = Date.now() }) {
  if (record?.status !== 'trial' || record.version !== version) return { record, drop: null }
  return {
    record: { status: 'good', version, from: record.from, at: now },
    drop: record.previous || null
  }
}

function onBootFailed(record, { version, now = Date.now() }) {
  if (record?.status !== 'trial' || record.version !== version || !record.launching) {
    return { action: 'none', record }
  }
  const failures = (record.failures || 0) + 1
  const next = { ...record, failures, launching: false, at: now }
  return { action: failures >= BOOT_TRIES ? 'rollback' : 'relaunch', record: next }
}

// A quit before the worker said booted doesn't count against the version
function onQuit(record) {
  if (record?.status !== 'trial' || !record.launching) return record
  return { ...record, launching: false }
}

function rolledBack(record, { now = Date.now(), reason = 'boot' } = {}) {
  return {
    status: 'rolled-back',
    version: record.version,
    from: record.from,
    reason,
    at: now,
    reported: false
  }
}

// The version a rolled-back app should not download again, or a place it can't update from:
// the update is held, and the window says why. null: go on
function heldFor({ record, place, remote, current }) {
  if (!remote || !newer(remote, current)) return null
  if (record?.status === 'rolled-back' && record.version === remote) {
    return { reason: 'rolled-back', version: remote, from: record.from }
  }
  if (place && !place.writable && place.reason !== 'dev') {
    return { reason: place.reason, version: remote }
  }
  return null
}

async function readGuard(file, fsp = fs.promises) {
  try {
    const record = JSON.parse(await fsp.readFile(file, 'utf8'))
    return record && typeof record === 'object' && typeof record.status === 'string' ? record : null
  } catch {
    return null
  }
}

async function writeGuard(file, record, fsp = fs.promises) {
  if (!record) return fsp.rm(file, { force: true })
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  await fsp.writeFile(tmp, JSON.stringify(record))
  await fsp.rename(tmp, file)
}

async function exists(fsp, file) {
  try {
    await fsp.lstat(file)
    return true
  } catch {
    return false
  }
}

module.exports = {
  noop,
  onLaunch,
  onBooted,
  onBootFailed,
  onQuit,
  rolledBack,
  heldFor,
  readGuard,
  writeGuard,
  keepPrevious,
  rollback,
  checksOut,
  plistVersion,
  GUARD,
  BOOT_TRIES,
  BOOT_MS,
  BACKOFF,
  newer,
  failure,
  failureOf,
  backoff,
  exists
}
