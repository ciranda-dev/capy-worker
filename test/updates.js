const test = require('brittle')
const fs = require('fs')
const path = require('path')
const U = require('../workers/lib/updates')
const { fsp, bundle } = require('./helpers/updates')

// Updates that never need a reinstall: where the app is and whether it can update
// itself there, a failure in words, the staged build checked, the previous app kept and put
// back, the guard of a new version's first launches, and the worker's apply that fails, waits
// and tries again
test('newer compares versions, a release above its own prereleases', (t) => {
  t.ok(U.newer('1.0.7', '1.0.6'))
  t.ok(U.newer('v2.0.0', '1.9.9'))
  t.absent(U.newer('1.0.6', '1.0.6'))
  t.absent(U.newer('1.0.5', '1.0.6'))
  t.ok(U.newer('1.0.7', '1.0.7-beta'))
  t.absent(U.newer('1.0.7-beta', '1.0.7'))
  t.ok(U.newer('1.0.7-beta.2', '1.0.7-beta.1'))
  t.absent(U.newer(null, '0.0.0'))
  t.ok(U.newer('1.0', '0.9.x'))
})

test('backoff waits longer after each failure, up to an hour', (t) => {
  t.is(U.backoff(0), 60 * 1000)
  t.is(U.backoff(1), 60 * 1000)
  t.is(U.backoff(2), 5 * 60 * 1000)
  t.is(U.backoff(3), 15 * 60 * 1000)
  t.is(U.backoff(9), 60 * 60 * 1000)
})

test('placeOf says whether the swap can replace the app where it is', (t) => {
  const ok = { dev: 1 }
  const room = { dev: 1, free: 10e9 }
  const mac = (app, target = ok, parent = ok, storage = room) =>
    U.placeOf({ platform: 'darwin', app, target, parent, storage })

  t.alike(U.placeOf({ platform: 'darwin', app: null }), {
    path: null,
    kind: 'dev',
    writable: false,
    reason: 'dev'
  })
  t.alike(mac('/Applications/Capy.app'), {
    path: '/Applications/Capy.app',
    kind: 'app',
    writable: true,
    reason: null
  })
  t.is(mac('/private/var/folders/x/T/AppTranslocation/1/d/Capy.app').reason, 'translocated')
  t.is(mac('/Volumes/Capy 1.0.6/Capy.app', { error: 'EROFS' }).reason, 'disk-image')
  t.is(mac('/Users/a/Capy.app', ok, { error: 'EROFS' }).reason, 'read-only')
  t.is(mac('/Applications/Capy.app', { error: 'EACCES' }).reason, 'permission')
  t.is(mac('/Applications/Capy.app', { error: 'ENOENT' }).reason, 'missing')
  t.is(mac('/Applications/Capy.app', null).reason, 'missing')
  t.is(mac('/Volumes/Data/Capy.app', { dev: 2 }, { dev: 2 }).reason, 'other-disk')
  t.is(mac('/Applications/Capy.app', ok, ok, { dev: 1, free: 1e6 }).reason, 'disk-full')
  t.is(mac('/Applications/Capy.app', ok, ok, null).reason, null)

  const linux = (env, extra = {}) =>
    U.placeOf({ platform: 'linux', app: '/home/a/Capy.AppImage', env, ...extra })
  t.is(linux({ SNAP: '/snap/capy' }).kind, 'snap')
  t.is(linux({ SNAP: '/snap/capy' }).reason, 'store')
  t.is(linux({ FLATPAK_ID: 'to.capy' }).kind, 'flatpak')
  t.is(linux({}, { flatpak: true }).reason, 'store')
  t.is(linux({}).reason, 'not-appimage')
  const image = linux({ APPIMAGE: '/home/a/Capy.AppImage' }, { target: ok, parent: ok })
  t.alike(image, { path: '/home/a/Capy.AppImage', kind: 'appimage', writable: true, reason: null })
  t.is(
    linux({ APPIMAGE: '/opt/Capy.AppImage' }, { target: { error: 'EROFS' }, parent: ok }).reason,
    'read-only'
  )

  const win = (storage) => U.placeOf({ platform: 'win32', app: 'C:\\Capy.exe', storage })
  t.alike(win(room), { path: 'C:\\Capy.exe', kind: 'msix', writable: true, reason: null })
  t.is(win({ free: 1 }).reason, 'disk-full')
})

test('inspectPlace reads the place from the file system', async (t) => {
  const dir = await t.tmp()
  const app = path.join(dir, 'apps', 'Capy.app')
  await fsp.mkdir(app, { recursive: true })
  const storage = path.join(dir, 'storage')

  t.is((await U.inspectPlace({ platform: 'darwin', app: null, dir: storage })).kind, 'dev')
  const here = await U.inspectPlace({ platform: 'darwin', app, dir: storage })
  t.is(here.writable, true, 'a folder this user owns, on the storage disk')
  const gone = await U.inspectPlace({ platform: 'darwin', app: app + '-gone', dir: storage })
  t.is(gone.reason, 'missing')

  const file = path.join(dir, 'Capy.AppImage')
  await fsp.writeFile(file, 'elf')
  const image = await U.inspectPlace({
    platform: 'linux',
    app: file,
    dir: storage,
    env: { APPIMAGE: file }
  })
  t.is(image.writable, true)

  // A storage that can't be read says nothing of the disk; a stat with no code is a refusal
  const broken = {
    ...fsp,
    mkdir: () => Promise.reject(new Error('no')),
    stat: (p) => (p === app ? Promise.reject(new Error('odd')) : fsp.stat(p))
  }
  const refused = await U.inspectPlace({ platform: 'darwin', app, dir: storage, fsp: broken })
  t.is(refused.reason, 'permission')
})

test('failureOf turns an error into a reason the window words', (t) => {
  const code = (c) => U.failureOf(Object.assign(new Error('x'), { code: c })).reason
  t.is(code('EROFS'), 'read-only')
  t.is(code('EACCES'), 'permission')
  t.is(code('EPERM'), 'permission')
  t.is(code('EXDEV'), 'other-disk')
  t.is(code('ENOSPC'), 'disk-full')
  t.is(code('ENOENT'), 'damaged')
  const text = (m) => U.failureOf(new Error(m)).reason
  t.is(text('Deployment failed with HRESULT: 0x80070070'), 'disk-full')
  t.is(text('0x800B0109: root certificate not trusted'), 'untrusted')
  t.is(text('0x80073CFF: needs a developer license'), 'sideloading-off')
  t.is(text('something else'), 'unknown')
  t.alike(U.failureOf(U.failure('timeout')), { reason: 'timeout', message: 'timeout' })
  t.is(U.failureOf('plain').message, 'plain')
  t.is(U.failureOf(null).reason, 'unknown')
  t.is(U.failureOf(new Error('y'.repeat(400))).message.length, 300)
})

test('checksOut checks the staged build is whole', async (t) => {
  const dir = await t.tmp()
  const staged = path.join(dir, 'Capy.app')
  await bundle(staged, '1.0.8')
  const mac = (version, executable = 'Capy') =>
    U.checksOut({ platform: 'darwin', staged, version, executable })
  t.ok(await mac('1.0.8'))
  t.ok(await mac(null), 'with no version to compare, the bundle is enough')
  t.absent(await mac('1.0.9'), 'another version')
  t.absent(await mac('1.0.8', 'Other'), 'no executable')

  const image = path.join(dir, 'Capy.AppImage')
  await fsp.writeFile(image, 'elf')
  await fsp.chmod(image, 0o644)
  t.ok(await U.checksOut({ platform: 'linux', staged: image }))
  t.ok(((await fsp.stat(image)).mode & 0o111) !== 0, 'made executable')
  await fsp.writeFile(path.join(dir, 'empty'), '')
  t.absent(await U.checksOut({ platform: 'linux', staged: path.join(dir, 'empty') }))
  t.absent(await U.checksOut({ platform: 'win32', staged: dir }), 'a folder is no MSIX')
  t.ok(await U.checksOut({ platform: 'win32', staged: image }))
  t.absent(await U.checksOut({ platform: 'win32', staged: path.join(dir, 'none') }))
  t.is(U.plistVersion('<plist/>'), null)
})

test('keepPrevious keeps a copy of the app, and rollback puts it back', async (t) => {
  const dir = await t.tmp()

  t.is(await U.keepPrevious({ platform: 'win32', app: 'x', previous: 'y' }), null)

  // macOS: a clone of the bundle, its links as links
  const app = path.join(dir, 'Applications', 'Capy.app')
  await bundle(app, '1.0.7')
  await fsp.mkdir(path.join(app, 'Contents', 'Frameworks', 'A'), { recursive: true })
  await fsp.symlink('A', path.join(app, 'Contents', 'Frameworks', 'Current'))
  const previous = path.join(dir, 'storage', 'previous', 'Capy.app')
  t.is(await U.keepPrevious({ platform: 'darwin', app, previous }), previous)
  t.is(U.plistVersion(await fsp.readFile(path.join(previous, 'Contents', 'Info.plist'))), '1.0.7')
  t.is(await fsp.readlink(path.join(previous, 'Contents', 'Frameworks', 'Current')), 'A')

  // The new version goes in, and doesn't start: the previous one comes back
  await fsp.rm(app, { recursive: true })
  await bundle(app, '1.0.8')
  const aside = path.join(dir, 'storage', 'failed', 'Capy.app')
  await U.rollback({ platform: 'darwin', app, previous, aside })
  t.is(U.plistVersion(await fsp.readFile(path.join(app, 'Contents', 'Info.plist'))), '1.0.7')
  t.absent(fs.existsSync(aside), 'the one that failed is gone')
  t.absent(fs.existsSync(previous))

  await t.exception(U.rollback({ platform: 'darwin', app, previous, aside }), /no-previous/)
  await t.exception(U.rollback({ platform: 'darwin', app, previous: null, aside }), /no-previous/)

  // Linux: a second name for the AppImage, and one rename back
  const image = path.join(dir, 'Capy.AppImage')
  await fsp.writeFile(image, 'old')
  const kept = path.join(dir, 'storage', 'previous', 'Capy.AppImage')
  await U.keepPrevious({ platform: 'linux', app: image, previous: kept })
  await fsp.rm(image)
  await fsp.writeFile(image, 'new')
  await U.rollback({ platform: 'linux', app: image, previous: kept })
  t.is(await fsp.readFile(image, 'utf8'), 'old')

  // A second rename that fails puts the new one back where it was
  await bundle(previous, '1.0.7')
  let renames = 0
  const failing = {
    ...fsp,
    rename: (from, to) =>
      ++renames === 2 ? Promise.reject(new Error('busy')) : fsp.rename(from, to)
  }
  await t.exception(U.rollback({ fsp: failing, platform: 'darwin', app, previous, aside }), /busy/)
  t.is(U.plistVersion(await fsp.readFile(path.join(app, 'Contents', 'Info.plist'))), '1.0.7')
})

test('the guard: a new version is tried, kept once it boots, and put back after two failures', (t) => {
  const trial = {
    status: 'trial',
    version: '1.0.8',
    from: '1.0.7',
    previous: '/p/Capy.app',
    failures: 0,
    launching: false
  }
  const v8 = { version: '1.0.8', now: 5 }

  t.alike(U.onLaunch(null, v8), { action: 'none', record: null })
  t.alike(U.onLaunch(trial, { version: '1.0.7' }), { action: 'clear', record: null })

  const first = U.onLaunch(trial, v8)
  t.is(first.action, 'try')
  t.is(first.record.launching, true)
  t.is(first.record.at, 5)

  // Booted: good, and the previous app can go
  const good = U.onBooted(first.record, v8)
  t.alike(good, {
    record: { status: 'good', version: '1.0.8', from: '1.0.7', at: 5 },
    drop: '/p/Capy.app'
  })
  t.alike(U.onBooted(good.record, v8), { record: good.record, drop: null })
  t.is(U.onBooted({ ...first.record, previous: null }, v8).drop, null)
  t.is(U.onLaunch(good.record, v8).action, 'none')

  // A launch that crashed (never booted, never failed) counts at the next launch
  const second = U.onLaunch(first.record, v8)
  t.is(second.action, 'try')
  t.is(second.record.failures, 1)
  t.is(U.onLaunch(second.record, v8).action, 'rollback', 'two launches that died')

  // A failure seen while it runs: once more, then back
  const failed = U.onBootFailed(first.record, v8)
  t.is(failed.action, 'relaunch')
  t.is(failed.record.failures, 1)
  t.is(failed.record.launching, false)
  const again = U.onLaunch(failed.record, v8)
  t.is(again.action, 'try')
  t.is(U.onBootFailed(again.record, v8).action, 'rollback')
  t.is(U.onBootFailed(failed.record, v8).action, 'none', 'not launching: nothing to count')
  t.is(U.onBootFailed(null, v8).action, 'none')
  t.is(U.onBootFailed({ ...first.record, failures: undefined }, v8).record.failures, 1)
  t.is(U.onLaunch({ ...trial, failures: undefined }, v8).record.failures, 0)

  // A quit before booted doesn't count
  t.is(U.onQuit(first.record).launching, false)
  t.is(U.onQuit(trial), trial)
  t.is(U.onQuit(null), null)

  // Back on the previous version: it reports it once
  const back = U.rolledBack(again.record, { now: 9 })
  t.alike(back, {
    status: 'rolled-back',
    version: '1.0.8',
    from: '1.0.7',
    reason: 'boot',
    at: 9,
    reported: false
  })
  t.is(U.rolledBack(trial).reason, 'boot')
  const told = U.onLaunch(back, { version: '1.0.7' })
  t.is(told.action, 'report')
  t.is(told.record.reported, true)
  t.is(U.onLaunch(told.record, { version: '1.0.7' }).action, 'none')
})

test('heldFor holds a version that went back, and an update the place cannot take', (t) => {
  const ok = { writable: true }
  const back = { status: 'rolled-back', version: '1.0.8', from: '1.0.7' }
  const held = (record, place, remote) => U.heldFor({ record, place, remote, current: '1.0.7' })
  t.is(held(back, ok, null), null)
  t.is(held(back, ok, '1.0.7'), null, 'not newer')
  t.alike(held(back, ok, '1.0.8'), { reason: 'rolled-back', version: '1.0.8', from: '1.0.7' })
  t.is(held(back, ok, '1.0.9'), null, 'a newer version goes')
  t.alike(held(null, { writable: false, reason: 'disk-image' }, '1.0.8'), {
    reason: 'disk-image',
    version: '1.0.8'
  })
  t.is(held(null, { writable: false, reason: 'dev' }, '1.0.8'), null)
  t.is(held(null, null, '1.0.8'), null)
})

test('the guard file is written whole and read back', async (t) => {
  const file = path.join(await t.tmp(), 'pear-runtime', U.GUARD)
  t.is(await U.readGuard(file), null)
  await U.writeGuard(file, { status: 'trial', version: '1.0.8' })
  t.alike(await U.readGuard(file), { status: 'trial', version: '1.0.8' })
  await fsp.writeFile(file, '[1]')
  t.is(await U.readGuard(file), null)
  await fsp.writeFile(file, 'null')
  t.is(await U.readGuard(file), null)
  await U.writeGuard(file, null)
  t.absent(fs.existsSync(file))
})

test('linuxTarget and moveDecision', (t) => {
  t.is(
    U.linuxTarget({ appImage: '/media/usb/Capy.AppImage', home: '/home/a' }),
    path.join('/home/a', 'Applications', 'Capy.AppImage')
  )
  t.is(
    U.linuxTarget({ appImage: '/home/a/Downloads/Capy-linux-x64-1.0.7.AppImage', home: '/home/a' }),
    path.join('/home/a', 'Applications', 'Capy.AppImage'),
    'a fixed name whatever the download was called (12.13)'
  )
  t.is(U.linuxApp('/home/a'), path.join('/home/a', 'Applications', U.LINUX_APP))
  t.is(U.linuxTarget({ appImage: '/home/a/Applications/Capy.AppImage', home: '/home/a' }), null)
  t.is(U.linuxTarget({ appImage: null, home: '/home/a' }), null)
  t.is(U.moveDecision({ conflict: 'existsAndRunning', ours: '1', theirs: '2' }), 'default')
  t.is(U.moveDecision({ conflict: 'exists', ours: '1.0.7', theirs: null }), 'replace')
  t.is(U.moveDecision({ conflict: 'exists', ours: '1.0.7', theirs: '1.0.5' }), 'replace')
  t.is(U.moveDecision({ conflict: 'exists', ours: '1.0.7', theirs: '1.0.7' }), 'open-theirs')
  t.is(U.moveDecision({ conflict: 'exists', ours: '1.0.6', theirs: '1.0.7' }), 'open-theirs')
})
