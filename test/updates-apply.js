const test = require('brittle')
const fs = require('fs')
const path = require('path')
const { performance } = require('perf_hooks')
const U = require('../workers/lib/updates')
const { fsp, PLIST, bundle, FakeUpdater, worker } = require('./helpers/updates')

test('Updates follows the updater: checks, peers, progress, the download and errors', async (t) => {
  const w = await worker(t)
  const { updates, updater, clock } = w
  t.is(updates.status().state, 'idle')
  t.is(updates.status().enabled, true, 'it looks for updates unless it was told not to')
  const off = await worker(t, { extra: { enabled: false } })
  t.is(off.updates.status().enabled, false, 'with updates off it says so')
  t.is(updates.status().place, null, 'not looked at yet')
  t.is(w.watched[0], updater, 'onwatch hears every updater')

  updater.drive.core.peers = [{}, {}]
  updater.drive.core.emit('peer-add')
  t.is(updates.status().peers, 2)
  t.is(updates.status().peersAt, 1000)
  clock.now = 2000
  updater.drive.core.peers = []
  updater.drive.core.emit('peer-remove')
  t.is(updates.status().peers, 0)
  t.is(updates.status().peersAt, 1000, 'when they were last there')
  updater.drive.core.peers = undefined
  updater.drive.core.emit('peer-remove')
  t.is(updates.status().peers, 0)

  updater.emit('update-scheduled', 30000)
  t.is(updates.status().nextCheckAt, null)
  clock.now = 100000
  updater.emit('update-scheduled', 30000)
  t.is(updates.status().nextCheckAt, 130000)

  updater.emit('updating')
  t.is(updates.status().state, 'updating')
  t.is(updates.status().checkedAt, 100000)
  const before = w.said.length
  updater.emit('updating-progress', {
    peers: 2,
    download: { progress: 0.5, bytes: 50, speed: 3.4 }
  })
  updater.emit('updating-progress', { peers: 2, download: { progress: 0.501, bytes: 51 } })
  t.is(w.said.length, before + 1, 'said once per percent')
  t.alike(updates.status().progress, {
    percent: 50,
    bytes: 51,
    total: 102,
    speed: 0,
    left: null,
    peers: 2
  })
  updater.emit('updating-progress', null)
  t.alike(updates.status().progress, {
    percent: 0,
    bytes: 0,
    total: 0,
    speed: 0,
    left: null,
    peers: 0
  })

  updater.emit('updating-progress', { peers: 1, download: { progress: 0.001, bytes: 10 } })
  for (let i = 1; i <= 26; i++) {
    clock.now += 100
    updater.emit('updating-progress', {
      peers: 1,
      download: { progress: (10 + i * 100) / 10000, bytes: 10 + i * 100 }
    })
  }
  const measured = updates.status().progress
  t.ok(Math.abs(measured.speed - 1000) < 20, `about a thousand bytes a second (${measured.speed})`)
  t.ok(measured.left >= 7 && measured.left <= 9, `steady: about 8 s left (${measured.left})`)
  updater.emit('updating-progress', { peers: 1, download: { progress: 0.01, bytes: 100 } })
  t.is(updates.status().progress.speed, 0, 'a count that starts over starts the speed over')

  updater.emit('error', Object.assign(new Error('closed'), { code: 'ENOSPC' }))
  t.is(updates.status().state, 'idle', 'a download that failed is no download')
  t.is(updates.status().error.reason, 'disk-full')
  t.is(updates.status().error.during, 'check')
  updater.emit('error', new Error('again'))
  t.is(updates.status().state, 'idle')

  updater.nextVersion = '1.0.8'
  updater.emit('updated')
  t.is(updates.status().state, 'ready')
  t.is(updates.status().next, '1.0.8')
  t.is(updates.status().progress, null)

  const updaterNoVersion = new FakeUpdater()
  updates.watch(updaterNoVersion)
  t.is(updater.count(), 0, 'the old updater is let go')
  t.is(updater.drive.core.count(), 0)
  updaterNoVersion.emit('updated')
  t.is(updates.status().next, null)

  updates.close()
  const n = w.said.length
  updates._say()
  t.is(w.said.length, n, 'nothing said once closed')
})

test('Updates measures the first minute and the speed on the monotonic clock, whatever the wall clock does', async (t) => {
  const mono = { now: 0 }
  const w = await worker(t, { extra: { mono: () => mono.now } })
  const { updates, updater, clock } = w

  clock.now += 24 * 60 * 60 * 1000
  updater.emit('update-scheduled', 30000)
  t.is(updates.status().nextCheckAt, null, 'a wall clock a day ahead is still the first minute')
  mono.now = 60001
  clock.now = 500
  updater.emit('update-scheduled', 30000)
  t.is(
    updates.status().nextCheckAt,
    30500,
    'past the first minute, the time shown is the wall clock’s'
  )

  updater.emit('updating')
  updater.emit('updating-progress', { peers: 1, download: { progress: 0.001, bytes: 10 } })
  for (let i = 1; i <= 26; i++) {
    mono.now += 100
    clock.now += i % 2 ? 60 * 60 * 1000 : -2 * 60 * 60 * 1000
    updater.emit('updating-progress', {
      peers: 1,
      download: { progress: (10 + i * 100) / 10000, bytes: 10 + i * 100 }
    })
  }
  const measured = updates.status().progress
  t.ok(Math.abs(measured.speed - 1000) < 20, `about a thousand bytes a second (${measured.speed})`)
  t.ok(measured.left >= 7 && measured.left <= 9, `steady: about 8 s left (${measured.left})`)
})

test('Updates measures on performance.now() unless told otherwise', async (t) => {
  const before = performance.now()
  const w = await worker(t, { extra: { mono: undefined, now: () => -1e9 } })
  const started = w.updates.startedAt
  const read = w.updates.mono()
  t.ok(before <= started && started <= read && read <= performance.now(), 'the monotonic clock')
})

test('Updates says whether the staged build checks out (1.0.10, the restart by itself)', async (t) => {
  const w = await worker(t)
  t.is(w.updates.status().staged, null, 'nothing staged yet')
  await w.stage()
  t.is(w.updates.status().staged, null, 'not known the moment it lands')
  await w.updates._check(w.pear.updater)
  t.is(w.updates.status().staged, true)
  await w.stage('1.0.8', false)
  await w.updates._check(w.pear.updater)
  t.is(w.updates.status().staged, false, 'a bundle of another version')
  const old = w.pear.updater
  w.updates.watch(new old.constructor())
  await w.updates._check(old)
  t.is(w.updates.status().staged, false)
  w.updates.close()
})

test('Updates.skip: when the app looked, and what it holds', async (t) => {
  const plain = await worker(t)
  plain.clock.now = 5000
  t.is(await plain.updates.skip(), false)
  t.is(plain.updates.status().checkedAt, 5000)
  t.is(plain.updates.status().place.writable, true)

  const back = { status: 'rolled-back', version: '1.0.8', from: '1.0.7' }
  const w = await worker(t, { record: back, opts: { remote: '1.0.8' } })
  t.alike(w.updates.status().held, { reason: 'rolled-back', version: '1.0.8', from: '1.0.7' })
  t.is(await w.updates.skip(), true)
  w.updater.remote = '1.0.9'
  t.is(await w.updates.skip(), false)
  t.is(w.updates.status().held.reason, 'rolled-back', 'still says it went back')
  w.updater.remote = new Error('no peers')
  let answered = false
  const waiting = w.updates.skip().then((skip) => {
    answered = true
    return skip
  })
  await new Promise((resolve) => setImmediate(resolve))
  t.absent(answered, 'no version read: the check waits')
  w.updater.remote = '1.0.9'
  await w.advance(15000)
  t.is(await waiting, false, 'read once it could be: it goes on')

  const stuck = await worker(t, { app: false })
  stuck.updates.app = '/Volumes/Capy/Capy.app'
  stuck.updater.remote = '1.0.8'
  t.is(await stuck.updates.skip(), true)
  t.alike(stuck.updates.status().held, { reason: 'missing', version: '1.0.8' })
  stuck.updater.remote = '1.0.7'
  t.is(await stuck.updates.skip(), false)
  t.is(stuck.updates.status().held, null, 'nothing newer: nothing held')

  const snap = await worker(t, {
    platform: 'linux',
    record: { status: 'trial', version: '1.0.7', from: '1.0.6' },
    extra: { env: { SNAP: '/snap/capy/1' } }
  })
  snap.updater.remote = '1.0.7'
  t.is(await snap.updates.skip(), true)
  t.is(snap.updates.status().place.reason, 'store')
  t.is(snap.updates.status().held, null, 'nothing waits: the store brings it')
  t.alike(snap.updates.status().chain, { state: 'off', version: null, why: 'store' })

  const image = await worker(t, { platform: 'linux', extra: { env: { APPIMAGE: '/x' } } })
  t.is(image.updates.status().place?.kind ?? (await image.updates.place()).kind, 'appimage')
  const drive = image.updater.drive
  drive.entry = () => Promise.resolve(null)
  drive.list = async function* () {}
  image.updater.remote = '1.0.7'
  t.is(await image.updates.skip(), false, 'nothing newer: nothing to look for')
  image.updater.remote = '1.0.8'
  t.is(await image.updates.skip(), true)
  t.alike(image.updates.status().held, { reason: 'store-only', version: '1.0.8' })
  drive.list = async function* (prefix) {
    yield { key: prefix + '/x' }
  }
  t.is(await image.updates.skip(), false, 'a bundle’s files count')
  t.is(image.updates.status().held, null)
  drive.entry = () => Promise.resolve({ key: 'Capy.app' })
  t.is(await image.updates.skip(), false, 'and so does the file')
  drive.entry = () => Promise.reject(new Error('no peers'))
  t.is(await image.updates.skip(), false, 'a drive that can’t tell holds nothing')

  const none = await worker(t, { record: back })
  none.updates.updater = null
  t.is(await none.updates.skip(), false)
})

test('Updates.apply installs the staged update and keeps the previous app for the guard', async (t) => {
  const w = await worker(t)
  const staged = await w.stage('1.0.8')
  let swapped = false
  w.updater.apply = async () => {
    const old = w.appPath + '.old'
    await fsp.rename(w.appPath, old)
    await fsp.rename(staged, w.appPath)
    await fsp.rm(old, { recursive: true })
    swapped = true
  }
  w.updater.applied = true
  const first = w.updates.apply()
  t.is(w.updates.apply(), first, 'one apply at a time')
  t.alike(await first, { ok: true })
  t.ok(swapped)
  t.is(w.updates.status().state, 'installed')
  const record = await U.readGuard(path.join(w.dir, 'storage', 'pear-runtime', U.GUARD))
  t.is(record.status, 'trial')
  t.is(record.version, '1.0.8')
  t.is(record.from, '1.0.7')
  t.is(record.previous, path.join(w.dir, 'storage', 'pear-runtime', 'previous', 'Capy.app'))
  t.is(
    U.plistVersion(await fsp.readFile(path.join(record.previous, 'Contents', 'Info.plist'))),
    '1.0.7'
  )
})

test('Updates.apply fails in words, waits, and offers the update again', async (t) => {
  const w = await worker(t)

  let result = await w.updates.apply()
  t.is(result.ok, false)
  t.is(result.reason, 'not-ready')
  t.is(result.retryAt, 1000 + 60000)
  t.is(w.updates.status().state, 'failed')
  t.is(w.updates.status().failures, 1)

  await w.advance(60000)
  t.is(w.updates.status().state, 'idle')
  t.is(w.updates.status().retryAt, null)

  const staged = await w.stage('1.0.8')
  w.updater.apply = () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' }))
  result = await w.updates.apply()
  t.alike(result, {
    ok: false,
    reason: 'read-only',
    message: 'read-only',
    retryAt: w.clock.now + 5 * 60000
  })
  t.is(w.updates.status().error.version, '1.0.8')
  t.absent(fs.existsSync(path.join(w.dir, 'storage', 'pear-runtime', 'previous', 'Capy.app')))
  t.is(w.pending.size, 2, 'the retry, and the wait before an install by itself')

  await w.updates.retry()
  w.updates.state = 'ready'
  await w.updates.retry()
  w.updates.state = 'failed'
  await w.advance(5 * 60000)
  t.is(w.updates.status().state, 'ready')

  w.updater.apply = () => new Promise(() => {})
  const late = w.updates.apply()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 50))
  await w.advance(60000)
  t.is((await late).reason, 'timeout')

  await fsp.writeFile(path.join(staged, 'Contents', 'Info.plist'), PLIST('other'))
  const before = FakeUpdater.made
  result = await w.updates.apply()
  t.is(result.reason, 'damaged')
  t.is(FakeUpdater.made, before + 1)
  t.not(w.pear.updater, w.updater, 'a fresh updater')
  t.is(w.pear.updater.opts, w.pear.opts, 'made with the same options')
  t.absent(w.updater.closed, 'not closed: that would close the shared store')
  t.is(w.updater.updates, false, 'no check of its own again')
  await new Promise((resolve) => setImmediate(resolve))
  t.ok(w.updater.drive.blobs.core.closed)
  t.ok(w.updater.drive.db.closed)
  t.is(w.updates.status().state, 'failed')
})

test('Updates.apply: after a failed install, the worker says when its wait for the next one is over', async (t) => {
  const w = await worker(t)
  const A = require('../workers/lib/autoupdate')
  await w.stage('1.0.8')
  w.updater.apply = () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' }))
  await w.updates.apply()
  const first = w.updates.status().error
  t.is(first.during, 'apply')
  t.ok(first.waiting)
  t.is(first.at, w.clock.now, 'stamped for the person, never read for the wait')

  await w.advance(A.FAILED_WAIT / 2)
  await w.updates.apply()
  const second = w.updates.status().error
  t.not(second, first)
  t.ok(second.waiting, 'a second failure starts the wait again')
  t.is(first.waiting, true, 'the first wait, cleared, says nothing more')

  w.clock.now -= 24 * 60 * 60 * 1000
  w.updates.error.at = w.clock.now
  t.ok(w.updates.status().error.waiting, 'a wall clock set back changes nothing')

  const said = w.said.length
  await w.advance(24 * 60 * 60 * 1000 + A.FAILED_WAIT)
  t.is(w.updates.status().error, second)
  t.absent(second.waiting, 'over once its timer fires')
  t.ok(w.said.length > said, 'and the worker says so')
  t.is(
    A.readiness({ ...w.updates.status(), state: 'ready', staged: true }, { platform: 'darwin' }),
    null
  )
})

test('Updates.apply: a newer error ends the wait of a failed install', async (t) => {
  const w = await worker(t)
  const A = require('../workers/lib/autoupdate')
  await w.stage('1.0.8')
  w.updater.apply = () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' }))
  await w.updates.apply()
  const failed = w.updates.status().error
  const check = { reason: 'offline', at: w.clock.now, during: 'check' }
  w.updates.error = check
  await w.advance(60000)
  const said = w.said.length
  await w.advance(A.FAILED_WAIT)
  t.is(failed.waiting, true, 'its timer leaves an error no longer shown alone')
  t.is(w.updates.status().error, check)
  t.is(w.said.length, said, 'and says nothing')
})

test('Updates.close clears the wait of a failed install', async (t) => {
  const w = await worker(t)
  await w.stage('1.0.8')
  w.updater.apply = () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' }))
  await w.updates.apply()
  t.ok(w.updates._failedWait)
  w.updates.close()
  t.absent([...w.pending].some((timer) => timer === w.updates._failedWait))
})

test('Updates.retry: a place that still cannot take it, and files that went bad', async (t) => {
  const w = await worker(t)
  const staged = await w.stage('1.0.8')
  w.updates.state = 'failed'
  w.updates.app = path.join(w.dir, 'nowhere', 'Capy.app')
  await w.updates.retry()
  t.is(w.updates.status().state, 'failed')
  t.is(w.updates.status().error.reason, 'missing')
  t.is(w.updates.failures, 1)

  w.updates.app = w.appPath
  await fsp.rm(staged, { recursive: true })
  const before = FakeUpdater.made
  await w.updates.retry()
  t.is(FakeUpdater.made, before + 1, 'downloaded again')
  t.is(w.updates.status().state, 'idle')

  w.updates.state = 'failed'
  await w.updates.retry('updating')
  t.is(w.updates.status().state, 'updating')

  w.updates.close()
  w.updates._again()
  w.updates.updater = null
  w.updates.closed = false
  w.updates._again()
  w.updates.close()
  await w.updates.retry()
  t.is(FakeUpdater.made, before + 1)
})

test('Updates.apply in dev, on Windows, and when the previous app cannot be kept', async (t) => {
  const dev = await worker(t, { app: false })
  t.is((await dev.updates.apply()).reason, 'dev')
  const unbundled = await worker(t, { opts: { bundled: false } })
  t.is((await unbundled.updates.apply()).reason, 'dev')

  const noRoom = {
    ...fsp,
    link: () => Promise.reject(Object.assign(new Error('full'), { code: 'ENOSPC' })),
    mkdir: (p, o) => (p.includes('previous') ? Promise.reject(new Error('full')) : fsp.mkdir(p, o))
  }
  const w = await worker(t, { fsp: noRoom })
  await w.stage('1.0.8')
  t.alike(await w.updates.apply(), { ok: true })
  t.is(w.updates.status().error, null, 'a success clears the last error')
  const record = await U.readGuard(path.join(w.dir, 'storage', 'pear-runtime', U.GUARD))
  t.is(record.previous, null)

  const win = await worker(t, { platform: 'win32' })
  win.updates.name = 'Capy.msix'
  const next = path.join(win.dir, 'next')
  const msix = path.join(next, 'by-arch', 'darwin-arm64', 'app', 'Capy.msix')
  await fsp.mkdir(path.dirname(msix), { recursive: true })
  await fsp.writeFile(msix, 'msix')
  Object.assign(win.updater, { updated: true, next, nextVersion: '1.0.8' })
  t.alike(await win.updates.apply(), { ok: true })
  t.is((await U.readGuard(win.updates.guardFile)).previous, null)
})

test('Updates: a drive with no manifest, an app that moved away, a retry with no updater', async (t) => {
  const back = { status: 'rolled-back', version: '1.0.8', from: '1.0.7' }
  const w = await worker(t, { record: back })
  t.is(await w.updates.skip(), false, 'no version read: nothing held')

  await w.stage('1.0.8')
  await fsp.rm(w.appPath, { recursive: true })
  const result = await w.updates.apply()
  t.is(result.reason, 'missing', 'checked again right before the swap')

  await bundle(w.appPath, '1.0.7')
  w.updates.updater = null
  await w.updates.retry()
  t.is(w.updates.status().state, 'idle')
})
