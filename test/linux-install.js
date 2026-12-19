const test = require('brittle')
const fs = require('fs')
const path = require('path')
const L = require('../workers/lib/linux-install')
const U = require('../workers/lib/updates')

const fsp = fs.promises

// Capy installs itself on Linux: the decisions (when to move, when not), the desktop
// entry's text, and the whole install with a temp home and a fake AppImage file. There is no
// Linux here: the real AppImage run, the menu and a terminal that closes are checked by hand.

const png = (size) => Buffer.from(`png-${size}`)

// A home with a downloaded "AppImage" in Downloads and the shipped icons (not every size)
async function world(t, { sizes = L.SIZES } = {}) {
  const root = await t.tmp()
  const home = path.join(root, 'home')
  const icons = path.join(root, 'icons')
  const dir = path.join(root, 'storage')
  const loose = path.join(home, 'Downloads', 'Capy-linux-x64-1.0.7.AppImage')
  await fsp.mkdir(path.dirname(loose), { recursive: true })
  await fsp.mkdir(icons, { recursive: true })
  await fsp.writeFile(loose, 'appimage 1.0.7', { mode: 0o644 })
  for (const size of sizes) {
    await fsp.writeFile(path.join(icons, `icon-${size}x${size}.png`), png(size))
  }
  const started = []
  const refreshed = []
  const opts = {
    platform: 'linux',
    env: {},
    packaged: true,
    appImage: loose,
    home,
    dir,
    version: '1.0.7',
    icons,
    wmClass: 'capy',
    refresh: (d) => Promise.resolve(refreshed.push(d)),
    relaunch: (dest) => Promise.resolve(started.push(dest))
  }
  const mine = path.join(home, 'Applications', 'Capy.AppImage')
  const entry = path.join(home, '.local', 'share', 'applications', 'capy.desktop')
  return { root, home, loose, dir, opts, started, refreshed, mine, entry }
}

test('skipReason: only a packaged AppImage on Linux, never a store', (t) => {
  const ok = { platform: 'linux', packaged: true, appImage: '/a/Capy.AppImage', home: '/home/a' }
  t.is(L.skipReason(ok), null)
  t.is(L.skipReason({ ...ok, platform: 'darwin' }), 'not-linux')
  t.is(L.skipReason({ ...ok, platform: 'win32' }), 'not-linux')
  t.is(L.skipReason({ ...ok, packaged: false }), 'dev')
  t.is(L.skipReason({ ...ok, env: { SNAP: '/snap/capy/1' } }), 'store')
  t.is(L.skipReason({ ...ok, env: { SNAP_NAME: 'capy' } }), 'store')
  t.is(L.skipReason({ ...ok, env: { FLATPAK_ID: 'io.x.Capy' } }), 'store')
  t.is(L.skipReason({ ...ok, appImage: undefined }), 'not-appimage')
  t.is(L.skipReason({ ...ok, home: '' }), 'no-home')
  t.is(L.skipReason({ ...ok, home: 'relative' }), 'no-home')
})

test('placesOf: ~/Applications, ~/.local/share, or XDG_DATA_HOME when it is absolute', (t) => {
  const p = L.placesOf({ home: '/home/a' })
  t.is(p.app, '/home/a/Applications/Capy.AppImage')
  t.is(p.applications, '/home/a/.local/share/applications')
  t.is(p.desktop, '/home/a/.local/share/applications/capy.desktop')
  t.is(p.icon(256), '/home/a/.local/share/icons/hicolor/256x256/apps/capy.png')
  const x = L.placesOf({ home: '/home/a', env: { XDG_DATA_HOME: '/data' } })
  t.is(x.desktop, '/data/applications/capy.desktop')
  t.is(x.icon(16), '/data/icons/hicolor/16x16/apps/capy.png')
  t.is(x.app, '/home/a/Applications/Capy.AppImage', 'the app stays in ~/Applications')
  const bad = L.placesOf({ home: '/home/a', env: { XDG_DATA_HOME: 'data' } })
  t.is(bad.desktop, '/home/a/.local/share/applications/capy.desktop', 'a relative one is ignored')
  t.is(
    U.linuxTarget({ appImage: '/home/a/Downloads/Capy-linux-x64-1.0.7.AppImage', home: '/home/a' }),
    '/home/a/Applications/Capy.AppImage',
    'a fixed name, whatever the download was called'
  )
})

test('quoteExec and desktopEntry follow the desktop entry spec', (t) => {
  t.is(L.quoteExec('/home/a/Applications/Capy.AppImage'), '"/home/a/Applications/Capy.AppImage"')
  t.is(L.quoteExec('/home/a b/x'), '"/home/a b/x"', 'a space stays inside the quotes')
  t.is(
    L.quoteExec('/h/$x`y"z'),
    '"/h/\\\\$x\\\\`y\\\\"z"',
    'reserved characters: escaped, then doubled'
  )
  t.is(L.quoteExec('/h/a\\b'), '"/h/a\\\\\\\\b"', 'a backslash is four')
  t.is(L.quoteExec('/h/100%'), '"/h/100%%"', 'a percent sign is two')

  const text = L.desktopEntry({ exec: '/home/a/Applications/Capy.AppImage', wmClass: 'capy' })
  t.is(
    text,
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Capy',
      'Comment=Private peer-to-peer meeting rooms',
      'Exec="/home/a/Applications/Capy.AppImage" %U',
      'Icon=capy',
      'Terminal=false',
      'Categories=Network;InstantMessaging;AudioVideo;',
      'StartupWMClass=capy',
      'MimeType=x-scheme-handler/capy;',
      ''
    ].join('\n')
  )
  t.ok(
    L.desktopEntry({ exec: '/a/Capy.AppImage', extract: true }).includes(
      'Exec="/a/Capy.AppImage" --appimage-extract-and-run %U'
    ),
    'a computer without FUSE keeps the runtime flag in the menu'
  )
  t.ok(
    L.desktopEntry({ exec: '/a' }).includes('StartupWMClass=capy\n'),
    'the class defaults to the name'
  )
})

test('placeDecision: copy over nothing, unknown or older; open a newer or equal one', (t) => {
  const dest = '/h/Applications/Capy.AppImage'
  const at = (record, exists = true, ours = '1.0.7') =>
    L.placeDecision({ exists, record, dest, ours })
  t.is(at(null, false), 'copy', 'nothing there')
  t.is(at(null), 'copy', 'a file nobody recorded')
  t.is(at({ version: '1.0.7', path: '/elsewhere' }), 'copy', 'a record of another place')
  t.is(at({ path: dest }), 'copy', 'a record without a version')
  t.is(at({ version: '1.0.6', path: dest }), 'copy', 'an older one is replaced')
  t.is(at({ version: '1.0.7', path: dest }), 'open-theirs', 'the same one is not copied again')
  t.is(at({ version: '1.0.8', path: dest }), 'open-theirs', 'a newer one (the update) is kept')
  t.is(at({ version: '1.0.8-beta', path: dest }, true, '1.0.8'), 'copy')
})

test('relaunchCommand waits for the parent, then execs the AppImage', (t) => {
  const c = L.relaunchCommand({ exec: '/h/Capy.AppImage', args: ['--no-sandbox'], pid: 42 })
  t.is(c.command, '/bin/sh')
  t.is(c.args[0], '-c')
  t.ok(c.args[1].includes('kill -0 "$pid"') && c.args[1].endsWith('exec "$@"'))
  t.alike(c.args.slice(2), ['sh', '42', '/h/Capy.AppImage', '--no-sandbox'])
  const x = L.relaunchCommand({
    exec: '/h/Capy.AppImage',
    args: ['--appimage-extract-and-run', '--x'],
    pid: 1,
    extract: true
  })
  t.alike(x.args.slice(2), ['sh', '1', '/h/Capy.AppImage', '--appimage-extract-and-run', '--x'])
  t.is(L.relaunchCommand({ exec: '/a', pid: 1 }).args.length, 5, 'no arguments is fine')
})

test('extractedRun: the runtime unpacked it to /tmp/appimage_extracted_', (t) => {
  t.ok(L.extractedRun({ APPDIR: '/tmp/appimage_extracted_0a1b2c' }))
  t.absent(L.extractedRun({ APPDIR: '/tmp/.mount_CapyAb12' }))
  t.absent(L.extractedRun({}))
  t.absent(L.extractedRun())
})

test('selfInstall does nothing where it must not', async (t) => {
  const w = await world(t)
  for (const [patch, why] of [
    [{ platform: 'darwin' }, 'not-linux'],
    [{ packaged: false }, 'dev'],
    [{ env: { SNAP: '/snap' } }, 'store'],
    [{ env: { FLATPAK_ID: 'x' } }, 'store'],
    [{ appImage: undefined }, 'not-appimage']
  ]) {
    t.alike(await L.selfInstall({ ...w.opts, ...patch }), { done: 'skip', why })
  }
  t.absent(fs.existsSync(w.mine))
  t.absent(fs.existsSync(path.join(w.home, '.local')))
  t.alike(w.started, [])
})

test('a loose AppImage copies itself, writes its entry and icons, and opens from there', async (t) => {
  const w = await world(t)
  const res = await L.selfInstall(w.opts)
  t.alike(res, { done: 'relaunch', dest: w.mine, decision: 'copy' })
  t.alike(w.started, [w.mine], 'opened from the new place')

  t.is(fs.readFileSync(w.mine, 'utf8'), 'appimage 1.0.7', 'a copy of the file')
  t.is(fs.statSync(w.mine).mode & 0o777, 0o755, 'executable')
  t.ok(fs.existsSync(w.loose), 'the copy it started from is left alone')
  t.alike(fs.readdirSync(path.dirname(w.mine)), ['Capy.AppImage'], 'no temp file left')

  const entry = fs.readFileSync(w.entry, 'utf8')
  t.ok(entry.includes(`Exec="${w.mine}" %U`))
  t.ok(
    entry.includes('Icon=capy') && entry.includes('Terminal=false') && entry.includes('Name=Capy')
  )
  t.ok(entry.includes('Categories=Network;InstantMessaging;AudioVideo;'))
  for (const size of L.SIZES) {
    const icon = path.join(
      w.home,
      '.local/share/icons/hicolor',
      `${size}x${size}`,
      'apps',
      'capy.png'
    )
    t.alike(fs.readFileSync(icon), png(size), `the ${size}px icon`)
  }
  t.alike(w.refreshed, [path.dirname(w.entry)], 'the desktop database was told')
  t.alike(await L.readRecord(path.join(w.dir, L.RECORD)), { version: '1.0.7', path: w.mine })
})

test('an icon that is not shipped is skipped; the others are written', async (t) => {
  const w = await world(t, { sizes: [64, 256] })
  const res = await L.selfInstall(w.opts)
  t.is(res.done, 'relaunch')
  const apps = (s) =>
    path.join(w.home, '.local/share/icons/hicolor', `${s}x${s}`, 'apps', 'capy.png')
  t.ok(fs.existsSync(apps(64)) && fs.existsSync(apps(256)))
  t.absent(fs.existsSync(apps(16)))
})

test('at the right place it only makes sure the entry and icons are there and right', async (t) => {
  const w = await world(t)
  await fsp.mkdir(path.dirname(w.mine), { recursive: true })
  await fsp.copyFile(w.loose, w.mine)
  const here = { ...w.opts, appImage: w.mine }

  const first = await L.selfInstall(here)
  t.is(first.done, 'ready')
  t.is(first.changed.length, L.SIZES.length + 1, 'every icon and the entry')
  t.alike(w.started, [], 'no relaunch')
  t.alike(w.refreshed, [path.dirname(w.entry)])

  const again = await L.selfInstall(here)
  t.alike(again, { done: 'ready', changed: [] }, 'nothing to write the second time')
  t.is(w.refreshed.length, 1, 'and the database is left alone')

  // an entry that points somewhere else is written again
  fs.writeFileSync(w.entry, '[Desktop Entry]\nExec=/old/Capy.AppImage\n')
  const fixed = await L.selfInstall(here)
  t.alike(fixed.changed, [w.entry])
  t.ok(fs.readFileSync(w.entry, 'utf8').includes(`Exec="${w.mine}"`))

  // and one that is missing, with a changed icon
  fs.rmSync(w.entry)
  fs.writeFileSync(path.join(w.opts.icons, 'icon-16x16.png'), 'new')
  const back = await L.selfInstall(here)
  t.is(back.changed.length, 2)
  t.is(
    fs.readFileSync(path.join(w.home, '.local/share/icons/hicolor/16x16/apps/capy.png'), 'utf8'),
    'new'
  )
})

test('a run without FUSE keeps the runtime flag in the entry', async (t) => {
  const w = await world(t)
  await L.selfInstall({ ...w.opts, extract: true })
  t.ok(fs.readFileSync(w.entry, 'utf8').includes(`Exec="${w.mine}" --appimage-extract-and-run %U`))
})

test('the same file through a linked home counts as the right place', async (t) => {
  const w = await world(t)
  await fsp.mkdir(path.dirname(w.mine), { recursive: true })
  await fsp.copyFile(w.loose, w.mine)
  // HOME is /…/link-home, a link to the real one (/home -> /var/home); the AppImage runtime
  // reports the real path of the file
  const linked = path.join(w.root, 'link-home')
  fs.symlinkSync(w.home, linked)
  const res = await L.selfInstall({ ...w.opts, home: linked, appImage: fs.realpathSync(w.mine) })
  t.is(res.done, 'ready', 'both resolve to the same file')
  t.alike(w.started, [])
})

test('a run that is itself a relaunch, still in the wrong place, never relaunches again', async (t) => {
  const w = await world(t)
  const res = await L.selfInstall({ ...w.opts, env: { [L.MARKER]: '1' } })
  t.is(res.done, 'stay')
  t.ok(/running from/.test(res.error.message))
  t.alike(w.started, [])
  t.absent(fs.existsSync(w.mine), 'and nothing is copied')
  const forced = await L.selfInstall({ ...w.opts, env: { [L.MARKER]: '1' }, force: true })
  t.is(forced.done, 'relaunch', '"Move it for me" is a person asking')
})

test('an older Capy at the place is replaced; a newer or equal one is opened instead', async (t) => {
  const w = await world(t)
  await fsp.mkdir(path.dirname(w.mine), { recursive: true })
  const record = path.join(w.dir, L.RECORD)

  fs.writeFileSync(w.mine, 'older')
  await L.writeRecord(record, { version: '1.0.6', path: w.mine })
  t.is((await L.selfInstall(w.opts)).decision, 'copy')
  t.is(fs.readFileSync(w.mine, 'utf8'), 'appimage 1.0.7')

  fs.writeFileSync(w.mine, 'updated by the app')
  await L.writeRecord(record, { version: '1.0.8', path: w.mine })
  const res = await L.selfInstall(w.opts)
  t.is(res.decision, 'open-theirs')
  t.is(
    fs.readFileSync(w.mine, 'utf8'),
    'updated by the app',
    'not overwritten by an older download'
  )
  t.is(w.started.length, 2, 'it is opened')

  fs.writeFileSync(w.mine, '')
  const empty = await L.selfInstall(w.opts)
  t.is(empty.decision, 'copy', 'an empty file is not a Capy')
  t.is(fs.readFileSync(w.mine, 'utf8'), 'appimage 1.0.7')

  // the same version recorded: not copied a second time (a start that failed last time retries)
  fs.writeFileSync(w.mine, 'marker')
  await L.writeRecord(record, { version: '1.0.7', path: w.mine })
  t.is((await L.selfInstall(w.opts)).decision, 'open-theirs')
  t.is(fs.readFileSync(w.mine, 'utf8'), 'marker')
})

test('a copy that fails leaves nothing half-written and the app runs where it is', async (t) => {
  const w = await world(t)
  // ~/Applications is a file: no folder can be made there (a read-only or full disk acts the same)
  await fsp.writeFile(path.join(w.home, 'Applications'), 'in the way')
  const res = await L.selfInstall(w.opts)
  t.is(res.done, 'stay')
  t.ok(res.error)
  t.alike(w.started, [])
  t.absent(fs.existsSync(w.entry), 'no entry pointing at a file that is not there')

  // a copy that fails after it began removes its temp file
  const fake = {
    mkdir: () => Promise.resolve(),
    copyFile: () => Promise.reject(new Error('ENOSPC')),
    chmod: () => Promise.resolve(),
    rename: () => Promise.resolve(),
    rm: (f) => Promise.resolve(removed.push(f))
  }
  const removed = []
  await t.exception(() => L.copyApp({ from: '/a', dest: '/b/Capy.AppImage', fsp: fake }), /ENOSPC/)
  t.is(removed.length, 1)
  t.ok(removed[0].startsWith('/b/Capy.AppImage.part-'))
})

test('a start that fails keeps the app where it is, with the copy and entry in place', async (t) => {
  const w = await world(t)
  const res = await L.selfInstall({
    ...w.opts,
    relaunch: () => Promise.reject(new Error('spawn EACCES'))
  })
  t.is(res.done, 'stay')
  t.is(res.error.message, 'spawn EACCES')
  t.ok(fs.existsSync(w.mine) && fs.existsSync(w.entry))
  // and the next launch doesn't copy it again, it tries the start
  const next = await L.selfInstall(w.opts)
  t.is(next.decision, 'open-theirs')
  t.alike(w.started, [w.mine])
})

test('an entry or icon that cannot be written fails the install, a refresh that fails does not', async (t) => {
  const w = await world(t)
  await fsp.mkdir(path.join(w.home, '.local', 'share'), { recursive: true })
  await fsp.writeFile(path.join(w.home, '.local', 'share', 'applications'), 'in the way')
  const res = await L.selfInstall(w.opts)
  t.is(res.done, 'stay', 'no menu entry: nothing is relaunched')
  t.alike(w.started, [])

  const w2 = await world(t)
  const ok = await L.selfInstall({
    ...w2.opts,
    refresh: () => Promise.reject(new Error('no tool'))
  })
  t.is(ok.done, 'relaunch')
  const w3 = await world(t)
  const none = await L.selfInstall({ ...w3.opts, refresh: undefined })
  t.is(none.done, 'relaunch', 'a computer without update-desktop-database')
})

test('writeAtomic cleans its temp file when the rename fails', async (t) => {
  const w = await world(t)
  // the entry's place is a folder: the rename onto it fails
  await fsp.mkdir(path.join(w.home, '.local', 'share', 'applications', 'capy.desktop'), {
    recursive: true
  })
  const res = await L.selfInstall(w.opts)
  t.is(res.done, 'stay')
  const left = fs.readdirSync(path.join(w.home, '.local', 'share', 'applications'))
  t.alike(left, ['capy.desktop'], 'no .part file left')
})

test('readRecord ignores a missing or broken record', async (t) => {
  const dir = await t.tmp()
  const file = path.join(dir, L.RECORD)
  t.is(await L.readRecord(file), null)
  fs.writeFileSync(file, '{broken')
  t.is(await L.readRecord(file), null)
  fs.writeFileSync(file, JSON.stringify({ version: 1 }))
  t.is(await L.readRecord(file), null)
  await L.writeRecord(file, { version: '1.0.7', path: '/x' })
  t.alike(await L.readRecord(file), { version: '1.0.7', path: '/x' })
})

test('samePath: missing files are not the same, a file is itself', async (t) => {
  const dir = await t.tmp()
  const a = path.join(dir, 'a')
  fs.writeFileSync(a, 'x')
  t.ok(await L.samePath(fsp, a, a))
  t.absent(await L.samePath(fsp, a, path.join(dir, 'b')))
  t.absent(await L.samePath(fsp, a, null))
  t.ok(
    await L.samePath(fsp, path.join(dir, 'gone'), path.join(dir, 'gone')),
    'the same name when neither exists'
  )
})

test(
  'the relaunch command really waits for the parent and starts the file (Node)',
  { skip: typeof Bare !== 'undefined' },
  async (t) => {
    const { spawn } = require('child_process')
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const dir = await t.tmp()
    const target = path.join(dir, 'Capy.AppImage')
    fs.writeFileSync(target, '#!/bin/sh\necho "started $@ $CAPY_SELF_INSTALLED" > "$0.out"\n', {
      mode: 0o755
    })
    const start = (pid) => {
      const c = L.relaunchCommand({ exec: target, args: ['--x'], pid })
      const child = spawn(c.command, c.args, {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, [L.MARKER]: '1' }
      })
      child.unref()
    }
    const started = async (ms) => {
      const deadline = Date.now() + ms
      while (!fs.existsSync(target + '.out') && Date.now() < deadline) await sleep(50)
      return fs.existsSync(target + '.out')
    }

    // a parent that is alive: nothing starts until it is gone
    const parent = spawn('/bin/sh', ['-c', 'sleep 1.5'], { stdio: 'ignore' })
    start(parent.pid)
    t.absent(await started(600), 'it waits while the parent is running')
    t.ok(await started(5000), 'and starts when the parent is gone')
    t.is(
      fs.readFileSync(target + '.out', 'utf8').trim(),
      'started --x 1',
      'with its arguments and the marker'
    )

    // a parent that is gone already
    fs.rmSync(target + '.out')
    const gone = spawn('/bin/sh', ['-c', 'true'], { stdio: 'ignore' })
    await new Promise((resolve) => gone.once('exit', resolve))
    start(gone.pid)
    t.ok(await started(5000), 'starts at once')
  }
)
