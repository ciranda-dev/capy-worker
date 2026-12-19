const test = require('brittle')
const fs = require('fs')
const path = require('path')
const U = require('../workers/lib/updates')
const { fsp, FakeUpdater, worker } = require('./helpers/updates')

// A download that stops starts again by itself
test('Updates watches a download: armed by updating, bytes and files counted, done by updated', async (t) => {
  const stalls = []
  const w = await worker(t, { extra: { onstall: (s) => stalls.push(s) } })
  const u = w.updater
  t.is(w.updates.status().stall.stalled, false)
  u.emit('updating')
  t.ok(w.updates.watchdog.armed)
  u.emit('updating-progress', { download: { bytes: 100, progress: 0.1 }, peers: 2 })
  u.emit('updating-progress', { download: { bytes: 300, progress: 0.3 }, peers: 2 })
  t.is(w.updates.got, 300)
  u.emit('updating-delta', {})
  t.is(w.updates.got, 301)
  // A new check's mirror counts from 0 again: only growth counts
  u.emit('updating-progress', { download: { bytes: 50, progress: 0.05 }, peers: 2 })
  t.is(w.updates.got, 301)
  u.emit('updating-progress', { download: { bytes: 80, progress: 0.08 }, peers: 2 })
  t.is(w.updates.got, 331)
  const sample = await w.updates._sample()
  t.alike(sample, { got: 331, disk: 0, peers: 2, bytes: 80 })
  const progress = w.updates.progress
  w.updates.progress = null // before the mirror's first numbers: the drive's peers (one here)
  t.alike(await w.updates._sample(), { got: 331, disk: 0, peers: 1, bytes: 0 })
  w.updates.progress = progress
  // Stalled: the steps run through Updates.recover, and the report carries what was dropped
  await w.advance(10000)
  for (let i = 0; i < 12; i++) await w.advance(10000)
  t.is(w.updates.status().stall.stalled, true)
  t.is(w.updates.status().stall.step, 'peers')
  w.pear.updater.emit('updating-progress', { download: { bytes: 90, progress: 0.09 }, peers: 1 })
  await w.advance(10000)
  t.is(w.updates.status().stall.stalled, false)
  t.is(stalls.length, 1)
  t.is(stalls[0].worked, 'peers')
  t.is(stalls[0].dropped, 0)
  w.pear.updater.next = w.dir
  w.pear.updater.emit('updated')
  t.absent(w.updates.watchdog.armed)
  w.updates.close()
  t.ok(w.updates.watchdog.closed)
})

test('Updates.recover: peers drops the stuck connections and asks the swarm again', async (t) => {
  let refound = 0
  const w = await worker(t, { extra: { refind: () => Promise.resolve(refound++) } })
  const stuck = {
    destroyed: false,
    destroy() {
      this.destroyed = true
    }
  }
  const idle = {
    destroyed: false,
    destroy() {
      this.destroyed = true
    }
  }
  w.updater.drive.blobs.core.peers = [
    { inflight: 4, stream: stuck },
    { inflight: 0, stream: idle }
  ]
  await w.updates.recover('peers')
  t.ok(stuck.destroyed)
  t.absent(idle.destroyed, 'a peer with nothing asked of it stays')
  t.is(refound, 1)
  t.is(w.updates.dropped, 1)
  t.is(w.pear.updater, w.updater, 'the same updater')
  // A refind that never answers is cut off
  w.updates.refind = () => new Promise(() => {})
  const late = w.updates.recover('peers')
  await new Promise((resolve) => setImmediate(resolve))
  await w.advance(30000)
  await late
  // No blobs yet: only the drive's core
  w.updates.refind = () => Promise.resolve(refound++)
  w.updater.drive.blobs = null
  await w.updates.recover('peers')
})

test('Updates.recover: a new updater on the same store, then the download dropped', async (t) => {
  const w = await worker(t)
  const before = FakeUpdater.made
  const first = w.updater
  await w.updates.recover('updater')
  t.is(FakeUpdater.made, before + 1)
  t.not(w.pear.updater, first)
  t.is(first.updates, false)
  t.absent(first.closed)
  t.alike(first.drive.cleared, [], 'the blocks stay')
  // restart: the blocks of the update cleared first
  const second = w.pear.updater
  await w.updates.recover('restart')
  t.is(FakeUpdater.made, before + 2)
  t.alike(second.drive.cleared, [
    '/by-arch/darwin-arm64/app/Capy.app',
    '/by-arch/darwin-arm64/app/Capy.app/Contents/Info.plist'
  ])
  t.is(second.updates, false)
  // A clear that hangs is cut off, and the new updater comes anyway
  const third = w.pear.updater
  third.drive.clear = () => new Promise(() => {})
  const late = w.updates.recover('restart')
  await new Promise((resolve) => setImmediate(resolve))
  await w.advance(60000)
  await late
  t.is(FakeUpdater.made, before + 3)
  // Closed, or no updater: nothing
  w.updates.close()
  await w.updates.recover('updater')
  t.is(FakeUpdater.made, before + 3)
  w.updates.closed = false
  w.updates.updater = null
  await w.updates.recover('peers')
  t.is(FakeUpdater.made, before + 3)
})

test('Updates: a held update disarms the watchdog', async (t) => {
  const w = await worker(t, {
    record: { status: 'rolled-back', version: '1.0.8', from: '1.0.7', reported: true },
    opts: { remote: '1.0.8' }
  })
  w.updater.emit('updating')
  t.ok(w.updates.watchdog.armed)
  t.ok(await w.updates.skip())
  t.absent(w.updates.watchdog.armed)
})

test('retire, clearDownload and diskBytes', async (t) => {
  // retire closes what the updater has open, and a session that fails to close doesn't stop it
  const closed = []
  const s = (name, fail) => ({
    close: () => (closed.push(name), fail ? Promise.reject(new Error('x')) : Promise.resolve())
  })
  await U.retire({
    checkout: s('checkout', true),
    drive: { blobs: { core: s('blobs') }, db: s('db') }
  })
  t.alike(closed, ['checkout', 'blobs', 'db'])
  await U.retire({ checkout: null, drive: { blobs: null, db: null } })
  // clearDownload: the one file, and every file under a bundle
  const cleared = []
  const drive = {
    clear: (key) => Promise.resolve(cleared.push(key)),
    list: async function* () {
      yield { key: '/by-arch/linux-x64/app/Capy.AppImage/x' }
    }
  }
  await U.clearDownload({ drive }, 'linux-x64', 'Capy.AppImage')
  t.alike(cleared, [
    '/by-arch/linux-x64/app/Capy.AppImage',
    '/by-arch/linux-x64/app/Capy.AppImage/x'
  ])
  // diskBytes: every file under the folder, none when it isn't there, unreadable ones skipped
  const dir = await t.tmp()
  await fsp.mkdir(path.join(dir, 'a', 'b'), { recursive: true })
  await fsp.writeFile(path.join(dir, 'a', 'one'), 'xx')
  await fsp.writeFile(path.join(dir, 'a', 'b', 'two'), 'yyy')
  t.is(await U.diskBytes(fsp, dir), 5)
  t.is(await U.diskBytes(fsp, path.join(dir, 'nowhere')), 0)
  const flaky = {
    readdir: fsp.readdir,
    lstat: (file) => (file.endsWith('one') ? Promise.reject(new Error('gone')) : fsp.lstat(file))
  }
  t.is(await U.diskBytes(flaky, dir), 3)
  // At most so many entries are looked at
  const many = {
    readdir: () => Promise.resolve(new Array(20005).fill('f')),
    lstat: () => Promise.resolve({ isDirectory: () => false, size: 1 })
  }
  t.is(await U.diskBytes(many, dir), 20000)
})

test('1.0.18: a version that needs a newer macOS is held before it downloads, and never applied', async (t) => {
  const tmp = await t.tmp()
  const systemPlist = path.join(tmp, 'SystemVersion.plist')
  await fsp.writeFile(
    systemPlist,
    '<plist><dict><key>ProductVersion</key><string>12.7.4</string></dict></plist>'
  )
  const w = await worker(t, { extra: { systemPlist, release: '21.6.0' } })
  t.is(w.updates.system, '12.7.4', 'this Mac, as macOS says it')
  const INFO = (version, min) =>
    `<plist><dict><key>CFBundleShortVersionString</key><string>${version}</string>` +
    `<key>LSMinimumSystemVersion</key><string>${min}</string></dict></plist>`
  const drive = w.updater.drive
  const asked = []
  let plist = () => Promise.resolve(Buffer.from(INFO('1.0.18', '13.0')))
  drive.get = (key) => {
    asked.push(key)
    return key.endsWith('/Info.plist')
      ? plist()
      : Promise.resolve(JSON.stringify({ version: w.updater.remote }))
  }
  w.updater.remote = '1.0.18'
  t.is(await w.updates.skip(), true, 'nothing downloads')
  t.ok(asked.includes('/by-arch/darwin-arm64/app/Capy.app/Contents/Info.plist'), 'its own plist')
  t.alike(w.updates.status().held, {
    reason: 'os-too-old',
    version: '1.0.18',
    os: 'macOS',
    min: '13.0'
  })
  t.is(w.updates.status().chain, null)

  // A Mac new enough goes on, and so does one whose new version's plist can't be read now
  w.updates.system = '13.0'
  t.is(await w.updates.skip(), false)
  t.is(w.updates.status().held, null)
  w.updates.system = '12.7.4'
  plist = () => Promise.reject(new Error('timed out'))
  t.is(await w.updates.skip(), false, 'the staged files say it later')
  w.updater.remote = '1.0.7'
  t.is(await w.updates.skip(), false, 'nothing newer: nothing to read')

  // The staged files say it: held, not ready, so nothing restarts into it
  const staged = await w.stage('1.0.18')
  await fsp.writeFile(path.join(staged, 'Contents', 'Info.plist'), INFO('1.0.18', '13.0'))
  await w.updates._check(w.pear.updater)
  const held = w.updates.status()
  t.is(held.state, 'idle')
  t.is(held.staged, false)
  t.is(held.next, null)
  t.is(held.held.reason, 'os-too-old')

  // Restart now refuses it, says why, and never tries again by itself
  w.updates.state = 'ready'
  w.pear.updater.updated = true
  const result = await w.updates.apply()
  t.alike(result, { ok: false, reason: 'os-too-old', version: '1.0.18', min: '13.0' })
  t.is(w.updates.status().state, 'idle')
  t.is(w.updates.status().error, null)
  t.is(w.updates.status().retryAt, null)
  t.ok(fs.readFileSync(path.join(w.appPath, 'Contents', 'Info.plist'), 'utf8').includes('1.0.7'))
  // …nor after a backoff that was due
  w.updates.state = 'failed'
  await w.updates.retry()
  t.is(w.updates.status().state, 'idle')
  t.is(w.updates.status().held.min, '13.0')

  // A Mac new enough applies it
  w.updates.system = '26.1'
  w.updates.held = null
  w.updates.state = 'ready'
  const ok = await w.updates.apply()
  t.is(ok.ok, true)

  // Read where nothing is: no hold
  t.is(await w.updates._tooOldStaged({ next: path.join(tmp, 'none') }), null)
  t.is(await w.updates._tooOldStaged({}), null, 'nothing staged')
  t.is(w.updates._osHeld('1.0.18', null), null, 'no plist, no minimum')
  w.updates.system = '12.7.4'
  const again = await w.stage('1.0.18')
  await fsp.writeFile(path.join(again, 'Contents', 'Info.plist'), INFO('1.0.18', '13.0'))
  t.is(
    (await w.updates._tooOldStaged({ next: w.pear.updater.next })).version,
    null,
    'a staged build whose version the updater does not say'
  )
  // Files that don't check out are not read for a minimum: staged again, as before
  await fsp.writeFile(path.join(again, 'Contents', 'Info.plist'), INFO('other', '13.0'))
  await w.updates._check(w.pear.updater)
  t.is(w.updates.status().staged, false)
})

test('1.0.18: nothing is held for the macOS version off a Mac, or with no app to update', async (t) => {
  const linux = await worker(t, { platform: 'linux', extra: { env: { APPIMAGE: '/x' } } })
  t.is(linux.updates.system, null)
  linux.updater.drive.get = (key) =>
    Promise.resolve(
      key.endsWith('/Info.plist')
        ? '<key>LSMinimumSystemVersion</key><string>99.0</string>'
        : JSON.stringify({ version: '1.0.18' })
    )
  linux.updater.drive.entry = () => Promise.resolve({ key: 'Capy' })
  t.is(await linux.updates._tooOldOnDrive(linux.updater, '1.0.18'), null)
  t.is(await linux.updates._tooOldStaged(linux.updater), null)
  const dev = await worker(t, { app: false })
  t.is(await dev.updates._tooOldOnDrive(dev.updater, '1.0.18'), null, 'npm start updates nothing')
})
