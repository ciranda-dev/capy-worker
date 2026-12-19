const fs = require('fs')
const path = require('path')
const { exists, newer } = require('./updates-guard')

const LOW_DISK = 500 * 1000 * 1000 // free bytes under which an update can't be staged

// The reasons an update can't land, as the window words them (renderer/js/update.js). The
// first ones are about where the app is, and a move fixes them
const PLACE_REASONS = ['disk-image', 'translocated', 'read-only', 'permission', 'other-disk']

// Whether the swap can replace the app where it is, from what the file system says of it:
// { path, kind, writable, reason }. kind: 'dev' (no app path: npm start), 'app' (macOS),
// 'appimage', 'snap', 'flatpak', 'linux' (packaged some other way), 'msix'
function placeOf({ platform, app, env = {}, flatpak = false, target, parent, storage }) {
  const at = (kind, reason = null) => ({ path: app || null, kind, writable: !reason, reason })
  if (!app) return at('dev', 'dev')
  if (platform === 'win32') return at('msix', lowDisk(storage))
  if (platform === 'linux') {
    if (env.SNAP) return at('snap', 'store')
    if (flatpak || env.FLATPAK_ID) return at('flatpak', 'store')
    if (!env.APPIMAGE) return at('linux', 'not-appimage')
  }
  const kind = platform === 'darwin' ? 'app' : 'appimage'
  if (platform === 'darwin' && app.includes('/AppTranslocation/')) return at(kind, 'translocated')
  if (!target || !parent) return at(kind, 'missing')
  const denied = target.error || parent.error
  if (denied === 'EROFS') {
    return at(
      kind,
      platform === 'darwin' && app.startsWith('/Volumes/') ? 'disk-image' : 'read-only'
    )
  }
  if (denied === 'ENOENT') return at(kind, 'missing')
  if (denied) return at(kind, 'permission')
  if (storage && storage.dev !== undefined && parent.dev !== storage.dev) {
    return at(kind, 'other-disk')
  }
  return at(kind, lowDisk(storage))
}

function lowDisk(storage) {
  return storage && typeof storage.free === 'number' && storage.free < LOW_DISK ? 'disk-full' : null
}

// What placeOf needs, read from the file system: can this user write the app and the folder it
// is in (the swap renames both), are they on the disk of the app's storage (a rename can't cross
// disks), and how much room is left there
async function inspectPlace({ platform, app, dir, env = {}, fsp = fs.promises }) {
  const facts = { platform, app, env }
  if (!app) return placeOf(facts)
  facts.flatpak = platform === 'linux' && (await exists(fsp, '/.flatpak-info'))
  facts.target = await probe(fsp, app)
  facts.parent = await probe(fsp, path.dirname(app))
  facts.storage = await room(fsp, dir)
  return placeOf(facts)
}

async function probe(fsp, file) {
  try {
    const st = await fsp.stat(file)
    await fsp.access(file, fs.constants.W_OK)
    return { dev: st.dev }
  } catch (err) {
    return { error: err.code || 'EACCES' }
  }
}

async function room(fsp, dir) {
  try {
    await fsp.mkdir(dir, { recursive: true })
    const st = await fsp.stat(dir)
    const sfs = await fsp.statfs(dir)
    return { dev: st.dev, free: sfs.bavail * sfs.bsize }
  } catch {
    return null
  }
}

// A fixed name, so the over-the-air update keeps swapping the same file whatever the downloaded
// one was called
const LINUX_APP = 'Capy.AppImage'

function linuxApp(home) {
  return path.join(home, 'Applications', LINUX_APP)
}

function linuxTarget({ appImage, home }) {
  if (!appImage || !home) return null
  const dest = linuxApp(home)
  return dest === appImage ? null : dest
}

// ---- macOS: what to do when Applications already has a Capy (moveToApplicationsFolder's
// conflictHandler). The newer one stays: this one replaces an older copy, and an equal or newer
// copy is opened instead of this one. A copy that is running already is left to Electron
function moveDecision({ conflict, ours, theirs }) {
  if (conflict === 'existsAndRunning') return 'default'
  if (!theirs) return 'replace'
  return newer(ours, theirs) ? 'replace' : 'open-theirs'
}

module.exports = {
  PLACE_REASONS,
  LOW_DISK,
  placeOf,
  lowDisk,
  inspectPlace,
  LINUX_APP,
  linuxApp,
  linuxTarget,
  moveDecision
}
