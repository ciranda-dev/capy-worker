const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const U = require('./updates')

const APP_FILE = U.LINUX_APP
const DESKTOP_FILE = 'capy.desktop'
const ICON_NAME = 'capy'
const SIZES = [16, 32, 64, 128, 256, 512]
const CATEGORIES = 'Network;InstantMessaging;AudioVideo;'
const RECORD = 'linux-install.json'
// a relaunch landing in the wrong place never relaunches again, so a bad path can't loop
const MARKER = 'CAPY_SELF_INSTALLED'
const EXTRACT = '--appimage-extract-and-run'

function skipReason({ platform, env = {}, packaged, appImage, home }) {
  if (platform !== 'linux') return 'not-linux'
  if (!packaged) return 'dev'
  if (env.SNAP || env.SNAP_NAME || env.FLATPAK_ID) return 'store'
  if (!appImage) return 'not-appimage'
  if (!home || !path.isAbsolute(home)) return 'no-home'
  return null
}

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

function quoteExec(file) {
  const quoted = String(file)
    .replace(/[\\"`$]/g, '\\$&')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '%%')
  return `"${quoted}"`
}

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

function placeDecision({ exists, record, dest, ours }) {
  if (!exists) return 'copy'
  if (!record || record.path !== dest || !record.version) return 'copy'
  return U.newer(ours, record.version) ? 'copy' : 'open-theirs'
}

function relaunchCommand({ exec, args = [], pid, extract = false }) {
  const script =
    'pid=$1; shift; n=0; while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 300 ]; do n=$((n+1)); sleep 0.2; done; exec "$@"'
  const own = args.filter((arg) => arg !== EXTRACT)
  return {
    command: '/bin/sh',
    args: ['-c', script, 'sh', String(pid), exec, ...(extract ? [EXTRACT] : []), ...own]
  }
}

function extractedRun(env = {}) {
  return /appimage_extracted_/.test(env.APPDIR || '')
}

const part = () => `.part-${Math.random().toString(36).slice(2, 8)}`

async function readOr(read, fallback = null) {
  try {
    return await read()
  } catch {
    return fallback
  }
}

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

// write to a name of its own, then rename, so half a file is never left in place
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
