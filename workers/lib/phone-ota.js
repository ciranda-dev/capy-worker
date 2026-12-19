const fs = require('fs')
const path = require('path')

// A phone's over-the-air bundle (pear-mobile on iOS and Android), and the two gaps the template
// leaves around it:
// - On 'updated' pear-mobile copies the drive's package.json beside the downloaded bundle, and
//   nothing waits for that copy. The phone's native boot only takes a bundle with that manifest
//   next to it, so a Restart pressed right away could swap in a bundle the phone never boots. An
//   apply first waits for the manifest (manifestReady).
// - The phone's boot guard (capy-mobile's modules/capy-ota) gives up on a bundle that stopped twice
//   before it said it had started: it boots the app's own bundle and writes the version it gave up
//   on into pear-runtime/ota/capy-rejected. The updater then skips that version (skipRejected), so
//   the app isn't handed the same broken bundle again; the next version comes as usual.

const REJECTED = 'capy-rejected'
const MAX_VERSION = 64 // a SemVer string, never a file's worth

// Where pear-mobile writes the manifest of the bundle the updater downloaded
function manifestPath(updater, host) {
  if (!updater.next) return null
  return path.join(updater.next, 'by-arch', host, 'app', updater.name, 'package.json')
}

// Resolves true once the downloaded bundle's manifest is on disk, false if it isn't within timeout
async function manifestReady(updater, host, { timeout = 10000, interval = 100 } = {}) {
  const file = manifestPath(updater, host)
  if (file === null) return false
  const until = Date.now() + timeout
  while (!(await exists(file))) {
    if (Date.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return true
}

// The version this phone's boot guard gave up on, or null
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

// The updater's skipUpdate on a phone: true when the drive holds the version the guard gave up on.
// Never throws: a drive that can't be read now is checked again at the next look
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
