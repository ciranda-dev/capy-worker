// Capy installs itself on Linux, the logic apart from Electron. An AppImage run from
// anywhere else (Downloads, a terminal) copies itself to ~/Applications/Capy.AppImage, writes a
// desktop entry and the icons so Capy is in the app menu, and is opened again from there, apart
// from the terminal. The copy it was started from is left alone. electron/install.js gives it the
// real process, home and spawn; the tests give it a temp home and fakes.
//
// The place is the one "Move it for me" uses (linuxTarget, a fixed name so the
// over-the-air update keeps swapping the same file); that button calls selfInstall too, so there
// is one path.
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const U = require('./updates')

const APP_FILE = U.LINUX_APP // ~/Applications/Capy.AppImage
const DESKTOP_FILE = 'capy.desktop'
const ICON_NAME = 'capy'
const SIZES = [16, 32, 64, 128, 256, 512] // build/icon/icon-<size>x<size>.png
const CATEGORIES = 'Network;InstantMessaging;AudioVideo;'
const RECORD = 'linux-install.json' // next to the update guard's: which version sits at the place
// Set on the app a relaunch starts: a relaunch that lands in the wrong place never relaunches
// again, so a bad path can't loop
const MARKER = 'CAPY_SELF_INSTALLED'
const EXTRACT = '--appimage-extract-and-run' // the AppImage runtime's flag for a computer without FUSE

// ---- Pure decisions

// Why nothing is done, or null when this launch is an AppImage Capy may install: a snap, a
// flatpak, a build that is not an AppImage and a dev run are never touched
function skipReason({ platform, env = {}, packaged, appImage, home }) {
  if (platform !== 'linux') return 'not-linux'
  if (!packaged) return 'dev'
  if (env.SNAP || env.SNAP_NAME || env.FLATPAK_ID) return 'store'
  if (!appImage) return 'not-appimage'
  if (!home || !path.isAbsolute(home)) return 'no-home'
  return null
}

// Every place the install writes. XDG_DATA_HOME moves the desktop entry and the icons when it
// is set to an absolute path, as the desktop entry spec says; the default is ~/.local/share
function placesOf({ home, env = {} }) {
  const data =
    env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : path.join(home, '.local', 'share')
  const applications = path.join(data, 'applications')
  return {
    app: U.linuxApp(home),
    applications,
    desktop: path.join(applications, DESKTOP_FILE),
    icon: (size) =>
      path.join(data, 'icons', 'hicolor', `${size}x${size}`, 'apps', ICON_NAME + '.png')
  }
}

// Exec's argument in double quotes, as the desktop entry spec words it: ", `, $ and \ get a
// backslash, then the string escape doubles every backslash, and a % is written %%
function quoteExec(file) {
  const quoted = String(file)
    .replace(/[\\"`$]/g, '\\$&')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '%%')
  return `"${quoted}"`
}

// The text of ~/.local/share/applications/capy.desktop. extract: this run had no FUSE, so the
// menu's launch needs the runtime's extract flag too. wmClass is the window class Electron gives
// Capy's windows (its lower-case name, as the AppImage maker's own entry says), so the menu and
// the dock match the window to this entry
function desktopEntry({ exec, extract = false, name = 'Capy', wmClass, scheme = 'capy' }) {
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${name}`,
    'Comment=Private peer-to-peer meeting rooms',
    `Exec=${quoteExec(exec)}${extract ? ' ' + EXTRACT : ''} %U`,
    `Icon=${ICON_NAME}`,
    'Terminal=false',
    `Categories=${CATEGORIES}`,
    `StartupWMClass=${wmClass || name.toLowerCase()}`,
    `MimeType=x-scheme-handler/${scheme};`
  ]
  return lines.join('\n') + '\n'
}

// What to do when ~/Applications/Capy.AppImage is already there and this one is a loose file:
// 'copy' (nothing there, an empty or unknown file, or an older Capy) or 'open-theirs' (the one
// there is this version or newer, as the record of its last install says: the over-the-air
// update keeps it current, so a loose older download must not replace it)
function placeDecision({ exists, record, dest, ours }) {
  if (!exists) return 'copy'
  if (!record || record.path !== dest || !record.version) return 'copy'
  return U.newer(ours, record.version) ? 'copy' : 'open-theirs'
}

// The command that opens the AppImage again, apart from the terminal that started this one: a
// shell waits for this process to be gone (the single-instance lock and the storage are free
// only then), then execs the AppImage. spawn's `detached` makes it a session of its own
function relaunchCommand({ exec, args = [], pid, extract = false }) {
  const script =
    'pid=$1; shift; n=0; while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 300 ]; do n=$((n+1)); sleep 0.2; done; exec "$@"'
  const own = args.filter((arg) => arg !== EXTRACT)
  return {
    command: '/bin/sh',
    args: ['-c', script, 'sh', String(pid), exec, ...(extract ? [EXTRACT] : []), ...own]
  }
}

// Whether this run had no FUSE: the AppImage runtime unpacked it to /tmp/appimage_extracted_<hash>
// (its --appimage-extract-and-run) instead of mounting it, and a start from the menu needs the
// same flag
function extractedRun(env = {}) {
  return /appimage_extracted_/.test(env.APPDIR || '')
}

// ---- The files

// A temp name of its own, so two writers never share one
const part = () => `.part-${Math.random().toString(36).slice(2, 8)}`

async function readOr(read, fallback = null) {
  try {
    return await read()
  } catch {
    return fallback
  }
}

// Same file, whatever the links: HOME can be a link (/home -> /var/home) and the AppImage runtime
// gives the real path
async function samePath(fsp, a, b) {
  if (!a || !b) return false
  const real = (file) => readOr(() => fsp.realpath(file), path.resolve(file))
  return (await real(a)) === (await real(b))
}

async function writeAtomic(fsp, file, data, mode) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}${part()}`
  try {
    await fsp.writeFile(tmp, data, { mode })
    await fsp.rename(tmp, file)
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

// The AppImage copied to its place without ever leaving half a file there: to a name of its own,
// executable, then one rename
async function copyApp({ from, dest, fsp = fs.promises }) {
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  const tmp = `${dest}${part()}`
  try {
    await fsp.copyFile(from, tmp)
    await fsp.chmod(tmp, 0o755)
    await fsp.rename(tmp, dest)
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

// The desktop entry and the icons at the places above, written only when they differ (so a menu
// entry that points at a file that is gone, or at another path, is written again). `changed` is
// what was written; the menu's database is refreshed when something was
async function integrate({ fsp = fs.promises, places, exec, extract, wmClass, icons, refresh }) {
  const changed = []
  for (const size of SIZES) {
    const want = await readOr(() => fsp.readFile(path.join(icons, `icon-${size}x${size}.png`)))
    if (!want) continue
    const have = await readOr(() => fsp.readFile(places.icon(size)))
    if (have && b4a.equals(have, want)) continue
    await writeAtomic(fsp, places.icon(size), want, 0o644)
    changed.push(places.icon(size))
  }
  const text = desktopEntry({ exec, extract, wmClass })
  if ((await readOr(() => fsp.readFile(places.desktop, 'utf8'))) !== text) {
    await writeAtomic(fsp, places.desktop, text, 0o644)
    changed.push(places.desktop)
  }
  if (changed.length && refresh) await refresh(places.applications).catch(() => {})
  return changed
}

function readRecord(file, fsp = fs.promises) {
  return readOr(async () => {
    const record = JSON.parse(await fsp.readFile(file, 'utf8'))
    return typeof record?.version === 'string' && typeof record?.path === 'string' ? record : null
  })
}

async function writeRecord(file, record, fsp = fs.promises) {
  await writeAtomic(fsp, file, JSON.stringify(record), 0o600)
}

// ---- The whole install

// At launch (or from "Move it for me", with force). Resolves
//   { done: 'skip', why }       nothing to do here (not an AppImage, a store, a dev run)
//   { done: 'ready', changed }  running from the right place; the entry and icons are there
//   { done: 'relaunch', dest }  copied (or found) and started from there: this one should quit
//   { done: 'stay', error }     something failed: keep running where this is, and note it
// relaunch(dest) starts the AppImage at dest apart from the terminal and throws when it can't.
// The marker in env says this run is itself a relaunch: one that is still in the wrong place
// goes on there and never relaunches again.
async function selfInstall({
  platform,
  env = {},
  packaged,
  appImage,
  home,
  dir,
  version,
  icons,
  wmClass,
  extract = false,
  force = false,
  refresh,
  relaunch,
  fsp = fs.promises
}) {
  const why = skipReason({ platform, env, packaged, appImage, home })
  if (why) return { done: 'skip', why }
  const places = placesOf({ home, env })
  const recordFile = path.join(dir, RECORD)
  try {
    if (await samePath(fsp, appImage, places.app)) {
      const changed = await integrate({
        fsp,
        places,
        exec: places.app,
        extract,
        wmClass,
        icons,
        refresh
      })
      await writeRecord(recordFile, { version, path: places.app }, fsp)
      return { done: 'ready', changed }
    }
    if (env[MARKER] && !force) {
      throw new Error(`Capy was opened again from ${places.app} but is running from ${appImage}`)
    }
    const exists = await readOr(async () => (await fsp.stat(places.app)).size > 0, false)
    const record = await readRecord(recordFile, fsp)
    const decision = placeDecision({ exists, record, dest: places.app, ours: version })
    if (decision === 'copy') {
      await copyApp({ from: appImage, dest: places.app, fsp })
      await writeRecord(recordFile, { version, path: places.app }, fsp)
    }
    await integrate({ fsp, places, exec: places.app, extract, wmClass, icons, refresh })
    await relaunch(places.app)
    return { done: 'relaunch', dest: places.app, decision }
  } catch (err) {
    return { done: 'stay', error: err }
  }
}

module.exports = {
  APP_FILE,
  DESKTOP_FILE,
  ICON_NAME,
  SIZES,
  CATEGORIES,
  RECORD,
  MARKER,
  EXTRACT,
  skipReason,
  placesOf,
  quoteExec,
  desktopEntry,
  placeDecision,
  relaunchCommand,
  extractedRun,
  samePath,
  copyApp,
  integrate,
  readRecord,
  writeRecord,
  selfInstall
}
