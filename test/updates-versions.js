const test = require('brittle')
const path = require('path')
const U = require('../workers/lib/updates')
const A = require('../workers/lib/autoupdate')
const { fsp, FakeUpdater, clockAndTimers, worker } = require('./helpers/updates')

const settle = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve))
}

const manifest = (version) => Promise.resolve(JSON.stringify({ version }))

const checkoutOf = (version) => ({ get: () => manifest(version), close: () => Promise.resolve() })

function heard() {
  const offers = []
  const replaced = []
  return {
    offers,
    replaced,
    extra: { onoffer: (v) => offers.push(v), onreplace: () => replaced.push(true) }
  }
}

function grow(updater, length, version) {
  updater.drive.core.length = length
  updater.remote = version
  updater.drive.core.emit('append')
}

const TRIAL = { status: 'trial', version: '1.0.7', from: '1.0.6', failures: 0, launching: true }

test('1.0.16: a check waits for the drive to be at its peers’ newest length, and reads the version there', async (t) => {
  const w = await worker(t, { opts: { peers: [], remote: '1.0.8' } })
  const { updates, updater, clock } = w
  const core = updater.drive.core
  const listening = core.count()
  await updates.place()
  t.is(updates.status().latest, null, 'nothing read: nothing to say "Up to date" with')
  let done = false
  const check = updates.skip().then((skip) => {
    done = true
    return skip
  })
  await settle()
  t.absent(done, 'no peer: it waits, whatever version this store holds')
  await w.advance(15000)
  await settle()
  t.absent(done, 'it looks again by itself, and still nobody')
  core.peers = [{ remoteSynced: true, remoteFork: 0, remoteLength: 12 }]
  core.length = 5
  core.emit('peer-add')
  await settle()
  t.absent(done, 'a peer ahead: it waits for what that peer has')
  clock.now = 40000
  grow(updater, 12, '1.0.9')
  t.is(await check, false, 'then the updater goes on, at the newest length')
  t.alike(updates.status().latest, { version: '1.0.9', at: 40000, newer: true })
  t.is(updates.latest.length, 12)
  await settle()
  t.is(core.count(), listening, 'its waits leave no listener behind')
})

test('a peer ahead is waited for a minute of the monotonic clock, whatever the wall clock does', async (t) => {
  const steady = clockAndTimers()
  steady.clock.now = 10 * 24 * 60 * 60 * 1000
  const w = await worker(t, {
    opts: { remote: '1.0.8' },
    extra: { mono: () => steady.clock.now, timers: steady.timers }
  })
  const core = w.updater.drive.core
  core.length = 1
  core.peers = [{ remoteFork: 0, remoteLength: 99 }]
  await w.updates.place()
  let done = false
  const check = w.updates.skip().then((skip) => {
    done = true
    return skip
  })
  await settle()
  w.clock.now += 24 * 60 * 60 * 1000
  await steady.advance(15000)
  await settle()
  t.absent(done, 'a wall clock a day ahead does not cut the wait short')
  w.clock.now -= 48 * 60 * 60 * 1000
  for (let i = 0; i < 2; i++) {
    await steady.advance(15000)
    await settle()
  }
  t.absent(done, 'three quarters of a minute is not a minute')
  await steady.advance(15000)
  t.is(await check, false, 'a minute, with the wall clock a day behind: the peer is let be')
})

test('1.0.16: the peers are asked again while they bring more; an ask that hangs is cut off', async (t) => {
  const w = await worker(t, { opts: { remote: '1.0.8' } })
  const drive = w.updater.drive
  let asks = 0
  drive.update = (opts) => {
    asks++
    t.alike(opts, { wait: true }, 'it waits for the peers, the docs’ way')
    return Promise.resolve(asks < 3)
  }
  t.is(await w.updates.skip(), false)
  t.is(asks, 3, 'longer twice, then nothing longer: at the newest')
  asks = 0
  drive.update = () => Promise.resolve(++asks > 0)
  t.is(await w.updates.skip(), false)
  t.is(asks, 8, 'never more than eight asks in a row')
  drive.update = () => new Promise(() => {})
  const late = w.updates.skip()
  await settle()
  await w.advance(30000)
  t.is(await late, false, 'cut off after 30 s: what the peers gave so far')
})

test('1.0.16: a peer that says it has more and never sends it is let be after a minute', async (t) => {
  const w = await worker(t, { opts: { remote: '1.0.8' } })
  const core = w.updater.drive.core
  core.length = 1
  core.peers = [{ remoteFork: 0, remoteLength: 99 }]
  await w.updates.place()
  let done = false
  const check = w.updates.skip().then((skip) => {
    done = true
    return skip
  })
  for (let i = 0; i < 3; i++) {
    await settle()
    await w.advance(15000)
  }
  await settle()
  t.absent(done, 'it waits a while for it')
  await w.advance(15000)
  t.is(await check, false, 'then what the others have is the newest')
  t.is(w.updates.latest.length, 1)
  const at = (peers) => U.ahead({ peers, fork: 0, length: 5 })
  t.is(at([{ remoteFork: 0, remoteLength: 6 }]), true)
  t.is(at([{ remoteSynced: false, remoteFork: 0, remoteLength: 6 }]), false, 'not said yet')
  t.is(at([{ remoteFork: 1, remoteLength: 6 }]), false, 'another fork')
  t.is(at([null, { remoteFork: 0, remoteLength: 5 }]), false, 'as long: not ahead')
  t.is(at(undefined), false)
  const says = (peers) => U.confirms({ peers, fork: 0, length: 5 })
  t.is(says([{ remoteFork: 0, remoteLength: 5 }]), true)
  t.is(says([{ remoteFork: 0, remoteLength: 0 }]), false, 'an app that just started tells nothing')
  t.is(says([{ remoteSynced: false, remoteFork: 0, remoteLength: 9 }]), false, 'not said yet')
  t.is(says([{ remoteFork: 1, remoteLength: 9 }]), false, 'another fork')
  t.is(says([null, {}]), true, 'a length not known: not held back for good')
  t.is(says(undefined), false)
})

test('1.0.16: a peer with less than this store says nothing of the newest', async (t) => {
  const w = await worker(t, { opts: { remote: '1.0.8' } })
  const core = w.updater.drive.core
  core.length = 5
  core.peers = [{ remoteFork: 0, remoteLength: 0 }]
  await w.updates.place()
  let done = false
  const check = w.updates.skip().then((skip) => {
    done = true
    return skip
  })
  await settle()
  await w.advance(15000)
  await settle()
  t.absent(done, 'only a peer that just started: it waits')
  t.is(w.updates.status().latest, null)
  core.peers.push({ remoteFork: 0, remoteLength: 5 })
  core.emit('peer-add')
  t.is(await check, false, 'a peer with as much: this is the newest')
  t.is(w.updates.latest.length, 5)
})

test('1.0.16: the version is read again when the drive grows meanwhile, and a bad manifest has none', async (t) => {
  const w = await worker(t)
  const drive = w.updater.drive
  let reads = 0
  drive.get = (key) => {
    if (key !== '/package.json') return Promise.resolve(null)
    if (++reads === 1) drive.core.length = 7
    return manifest('1.0.8')
  }
  t.is(await w.updates.skip(), false)
  t.is(reads, 2, 'read again at the new length')
  t.is(w.updates.latest.length, 7)
  drive.get = () => Promise.resolve('{not json')
  await w.updates.skip()
  t.is(w.updates.latest.version, null, 'a manifest that isn’t JSON has no version')
  t.is(w.updates.status().latest.newer, false, 'and none newer')
  drive.get = () => Promise.resolve('{}')
  await w.updates.skip()
  t.is(w.updates.latest.version, null)
})

test('1.0.16: a check waiting for the drive ends on close or when its updater is replaced', async (t) => {
  const waits = async (w) => {
    const listening = w.updater.drive.core.count()
    const check = w.updates.skip()
    while (w.updater.drive.core.count() === listening) await settle(1)
    return { check }
  }
  const closing = await worker(t, { opts: { peers: [] } })
  const { check } = await waits(closing)
  closing.updates.close()
  t.is(await check, true, 'closed: the updater’s check ends, so its close isn’t held')
  const replacing = await worker(t, { opts: { peers: [] } })
  const { check: other } = await waits(replacing)
  replacing.updates.watch(new FakeUpdater())
  t.is(await other, true, 'replaced: the stopped one checks nothing')
  const asking = await worker(t)
  asking.updater.drive.update = () => {
    asking.updates.watch(new FakeUpdater())
    return Promise.resolve(false)
  }
  t.is(await asking.updates.skip(), true)
  const reading = await worker(t)
  reading.updater.drive.get = () => {
    reading.updates.watch(new FakeUpdater())
    return manifest('1.0.8')
  }
  t.is(await reading.updates.skip(), true)
})

test('1.0.16: the newest already staged is not downloaded again', async (t) => {
  const w = await worker(t, { opts: { remote: '1.0.8' } })
  await w.stage('1.0.8')
  w.updater.length = 0
  t.is(await w.updates.skip(), true, 'the newest is the one staged: nothing to do again')
  w.updater.drive.core.length = 3
  t.is(await w.updates.skip(), false, 'a longer drive: the updater looks')
})

test('1.0.16: one version: offered once it landed, with the version read where it downloads', async (t) => {
  const h = heard()
  const w = await worker(t, { opts: { remote: '1.0.8' }, extra: h.extra })
  t.is(await w.updates.skip(), false)
  w.updater.checkout = checkoutOf('1.0.8')
  w.updater.emit('updating')
  t.is(w.updates.status().next, null, 'not read yet: no version said')
  await settle()
  t.is(w.updates.status().next, '1.0.8', 'the version it downloads, as read there')
  await w.stage('1.0.8')
  t.alike(h.offers, ['1.0.8'], 'offered once')
  t.alike(h.replaced, [])
  t.is(w.updates.status().state, 'ready')
  w.updater.checkout = { ...checkoutOf(), get: () => Promise.reject(new Error('gone')) }
  w.updater.emit('updating')
  await settle()
  t.is(w.updates.status().next, null)
  w.updater.checkout = checkoutOf('1.0.8')
  w.updater.emit('updating')
  w.updates.state = 'idle'
  await settle()
  t.is(w.updates.status().next, null)
})

test('1.0.16: two versions back to back: the newer one takes the place of the one downloading', async (t) => {
  const h = heard()
  const w = await worker(t, { opts: { remote: '1.0.8' }, extra: h.extra })
  const first = w.updater
  t.is(await w.updates.skip(), false)
  first.checkout = checkoutOf('1.0.8')
  first.emit('updating')
  await settle()
  t.is(w.updates.status().next, '1.0.8')
  const before = FakeUpdater.made
  grow(first, 9, '1.0.9')
  await settle()
  t.is(FakeUpdater.made, before + 1, 'a new updater on the same store')
  t.not(w.pear.updater, first)
  t.is(first.updates, false, 'the one downloading 1.0.8 is stopped')
  t.ok(first.drive.db.closed, 'by its own sessions')
  t.alike(h.replaced, [true], 'the window hears "updating" again at once')
  t.is(w.updates.status().state, 'updating')
  t.is(w.updates.status().next, null)
  t.is(w.updates.status().latest.version, '1.0.9')
  Object.assign(first, { updated: true, nextVersion: '1.0.8' })
  first.emit('updated')
  t.alike(h.offers, [], '1.0.8 is never offered')
  const fresh = w.pear.updater
  fresh.drive.core.length = 9
  fresh.remote = '1.0.9'
  t.is(await w.updates.skip(), false)
  await w.stage('1.0.9')
  t.alike(h.offers, ['1.0.9'], 'only the newest')
})

test('1.0.16: back to back, in the other orders: the older one never offered', async (t) => {
  const h = heard()
  const w = await worker(t, { opts: { remote: '1.0.8' }, extra: h.extra })
  t.is(await w.updates.skip(), false)
  w.updater.emit('updating')
  grow(w.updater, 9, '1.0.9')
  await settle()
  t.is(w.pear.updater, w.updater, 'nothing to compare with yet: it goes on')
  await w.stage('1.0.8')
  t.alike(h.offers, [], '1.0.8 landed after 1.0.9 was read: not offered')
  t.alike(h.replaced, [true])
  t.not(w.pear.updater, w.updater)

  const o = heard()
  const v = await worker(t, { opts: { remote: '1.0.8' }, extra: o.extra })
  t.is(await v.updates.skip(), false)
  grow(v.updater, 9, '1.0.9')
  await settle()
  t.is(v.updates.status().state, 'idle', 'nothing downloading: the updater’s own check takes it')
  v.updater.checkout = checkoutOf('1.0.8')
  v.updater.emit('updating')
  await settle()
  t.alike(o.replaced, [true], 'the download of 1.0.8 gives way as soon as its version is read')
  t.not(v.pear.updater, v.updater)
})

test('1.0.16: a newer version during the ready state replaces it, and a retry takes the newest', async (t) => {
  const h = heard()
  const w = await worker(t, { opts: { remote: '1.0.8' }, extra: h.extra })
  t.is(await w.updates.skip(), false)
  await w.stage('1.0.8')
  t.alike(h.offers, ['1.0.8'])
  grow(w.updater, 4, '1.0.8')
  await settle()
  t.is(w.updates.status().state, 'ready', 'the drive grew with nothing newer: it stays')
  grow(w.updater, 9, '1.0.9')
  await settle()
  t.alike(h.replaced, [true], 'the card goes back to downloading, for the newest')
  t.is(w.updates.status().state, 'updating')
  t.not(w.pear.updater, w.updater, 'the staged 1.0.8 goes with its updater')
  const fresh = w.pear.updater
  Object.assign(fresh, { remote: '1.0.9' })
  fresh.drive.core.length = 9
  await w.updates.skip()
  await w.stage('1.0.9')
  t.alike(h.offers, ['1.0.8', '1.0.9'], 'one restart applies 1.0.9')

  const r = heard()
  const failed = await worker(t, { opts: { remote: '1.0.8' }, extra: r.extra })
  await failed.updates.skip()
  await failed.stage('1.0.8')
  failed.updater.apply = () => Promise.reject(new Error('busy'))
  t.is((await failed.updates.apply()).ok, false)
  failed.updates.latest = { length: 9, version: '1.0.9', at: 1 }
  await failed.advance(60000)
  t.alike(r.replaced, [true])
  t.is(failed.updates.status().state, 'updating')
})

test('1.0.16: appends one look at a time; a replace waits for an apply, and nothing once closed', async (t) => {
  const h = heard()
  const w = await worker(t, { opts: { remote: '1.0.8' }, extra: h.extra })
  await w.updates.skip()
  await w.stage('1.0.8')
  const drive = w.updater.drive
  let reads = 0
  let release = null
  drive.get = () => {
    reads++
    if (reads === 1) return new Promise((resolve) => (release = resolve))
    return manifest('1.0.8')
  }
  drive.core.length = 2
  drive.core.emit('append')
  drive.core.emit('append')
  drive.core.emit('append')
  await settle()
  t.is(reads, 1, 'one read at a time')
  drive.core.length = 3
  release(JSON.stringify({ version: '1.0.8' }))
  await settle()
  t.is(reads, 2, 'then one more look, for all that came meanwhile')
  t.is(w.updates.latest.length, 3)
  drive.get = () => Promise.reject(new Error('gone'))
  drive.core.emit('append')
  await settle()
  t.is(w.updates.latest.length, 3)
  w.updates.applying = Promise.resolve()
  w.updates._replace()
  t.alike(h.replaced, [])
  w.updates.applying = null
  w.updates.close()
  w.updates._replace()
  w.updates.updater = null
  w.updates.closed = false
  w.updates._replace()
  t.alike(h.replaced, [], 'closed, or no updater: nothing to replace')
  await w.updates._look(w.updater)
})

test('1.0.16: after a restart into a version that isn’t the newest, the newest goes in by itself', async (t) => {
  const h = heard()
  const w = await worker(t, { record: TRIAL, opts: { remote: '1.0.9' }, extra: h.extra })
  t.alike(w.updates.status().chain, { state: 'checking', version: null, why: null })
  t.is(await w.updates.skip(), false)
  t.alike(w.updates.status().chain, { state: 'downloading', version: '1.0.9', why: null })
  w.updater.checkout = checkoutOf('1.0.9')
  w.updater.emit('updating')
  await settle()
  t.is(w.updates.status().chain.version, '1.0.9', 'the version downloading, as read there')
  const staged = await w.stage('1.0.9')
  t.is(w.updates.status().chain.state, 'downloading', 'not before its files check out')
  t.absent(A.chainDue(w.updates.status(), { platform: 'darwin' }))
  await w.updates._check(w.pear.updater)
  const status = w.updates.status()
  t.is(status.chain.state, 'ready')
  t.ok(A.chainDue(status, { platform: 'darwin' }), 'main applies it now, with no click')
  w.updater.apply = async () => {
    await fsp.rm(w.appPath, { recursive: true })
    await fsp.rename(staged, w.appPath)
  }
  t.alike(await w.updates.apply(), { ok: true })
  const record = await U.readGuard(w.updates.guardFile)
  t.is(record.version, '1.0.9')
  t.is(record.chain, 1, 'one launch went on by itself')
  t.is(record.newest, '1.0.9', 'and the drive said 1.0.9 was its newest')
  t.alike(h.offers, ['1.0.9'])
})

test('1.0.16: the chain is guarded: which launches go on, and never in a loop', async (t) => {
  const chainOf = async (record, opts = {}) => (await worker(t, { record, ...opts })).updates.chain
  t.ok(await chainOf({ ...TRIAL, chain: 1 }), 'a second launch in a row may go on')
  t.is(await chainOf({ ...TRIAL, chain: 2 }), null, 'never a third: the card offers it')
  t.is(await chainOf({ ...TRIAL, newest: '1.0.7' }), null, 'the apply knew this is the newest')
  t.is(await chainOf({ ...TRIAL, version: '1.0.6' }), null, 'a record of another version')
  t.is(await chainOf({ ...TRIAL, status: 'good' }), null, 'no update brought this launch')
  t.is(await chainOf(null), null)
  t.is(await chainOf(TRIAL, { platform: 'win32' }), null, 'never on Windows')
  t.is(await chainOf(TRIAL, { app: false }), null, 'never in dev')
  t.is(await chainOf(TRIAL, { extra: { enabled: false } }), null, 'nor with updates off')

  const plain = await worker(t, { opts: { remote: '1.0.8', peers: [] } })
  await plain.stage('1.0.8')
  await plain.updates.apply()
  const record = await U.readGuard(plain.updates.guardFile)
  t.is(record.chain, 0)
  t.is(record.newest, null, 'no peer said 1.0.8 is the newest')
})

test('1.0.16: the chain stops, and the window opens, when there is nothing to go on to', async (t) => {
  const latest = await worker(t, { record: TRIAL, opts: { remote: '1.0.7' } })
  await latest.updates.skip()
  t.is(latest.updates.status().latest.newer, false, 'what About calls "Up to date"')
  t.alike(latest.updates.status().chain, { state: 'off', version: null, why: 'latest' })
  const slow = await worker(t, { record: TRIAL, opts: { peers: [] } })
  await slow.advance(U.CHAIN_CHECK_MS)
  t.is(slow.updates.status().chain.why, 'slow')
  slow.updates._chainTo('downloading')
  t.is(slow.updates.status().chain.state, 'off', 'off stays off')
  slow.updates.close()
  const long = await worker(t, { record: TRIAL, opts: { remote: '1.0.9' } })
  await long.updates.skip()
  long.updates._chainTo('downloading')
  await long.advance(U.CHAIN_DOWNLOAD_MS)
  t.alike(long.updates.status().chain, { state: 'off', version: '1.0.9', why: 'slow' })
  const skipped = await worker(t, { record: TRIAL })
  skipped.updates.skipChain()
  t.is(skipped.updates.status().chain.why, 'skipped')
  const held = await worker(t, { record: TRIAL, opts: { remote: '1.0.9' } })
  held.updates.app = path.join(held.dir, 'gone', 'Capy.app')
  t.is(await held.updates.skip(), true)
  t.is(held.updates.status().chain.why, 'held')
  const broken = await worker(t, { record: TRIAL, opts: { remote: '1.0.9' } })
  await broken.updates.skip()
  broken.updater.emit('error', new Error('update not found'))
  t.is(broken.updates.status().chain.why, 'failed')
  const refused = await worker(t, { record: TRIAL, opts: { remote: '1.0.9' } })
  await refused.updates.skip()
  await refused.stage('1.0.9')
  refused.updater.apply = () => Promise.reject(new Error('no'))
  t.is((await refused.updates.apply()).ok, false)
  t.alike(refused.updates.status().chain, { state: 'off', version: '1.0.9', why: 'failed' })
  refused.updater.emit('error', new Error('again'))
  t.is(refused.updates.status().chain.why, 'failed')
})

test('1.0.16: the chain’s download that doesn’t check out is downloaded again, with nobody to click', async (t) => {
  const h = heard()
  const w = await worker(t, { record: TRIAL, opts: { remote: '1.0.9' }, extra: h.extra })
  await w.updates.skip()
  const before = FakeUpdater.made
  await w.stage('1.0.9', false)
  for (let i = 0; i < 200 && FakeUpdater.made === before; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  t.is(FakeUpdater.made, before + 1, 'a new updater stages it again')
  t.alike(h.replaced, [true])
  t.is(w.updates.status().chain.state, 'downloading')
})
