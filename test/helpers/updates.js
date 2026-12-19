const fs = require('fs')
const path = require('path')
const U = require('../../workers/lib/updates')

const fsp = fs.promises

const PLIST = (version) =>
  `<plist><dict><key>CFBundleShortVersionString</key>\n  <string>${version}</string></dict></plist>`

async function bundle(at, version) {
  await fsp.mkdir(path.join(at, 'Contents', 'MacOS'), { recursive: true })
  await fsp.writeFile(path.join(at, 'Contents', 'Info.plist'), PLIST(version))
  await fsp.writeFile(path.join(at, 'Contents', 'MacOS', 'Capy'), 'bin')
}

class Emitter {
  constructor() {
    this.handlers = new Map()
  }

  on(name, fn) {
    if (!this.handlers.has(name)) this.handlers.set(name, new Set())
    this.handlers.get(name).add(fn)
  }

  removeListener(name, fn) {
    this.handlers.get(name)?.delete(fn)
  }

  emit(name, ...args) {
    for (const fn of this.handlers.get(name) || []) fn(...args)
  }

  count() {
    let n = 0
    for (const set of this.handlers.values()) n += set.size
    return n
  }
}

class FakeUpdater extends Emitter {
  static made = 0

  constructor(opts = {}) {
    super()
    FakeUpdater.made++
    this.opts = opts
    this.bundled = opts.bundled !== false
    this.updated = false
    this.next = null
    this.nextVersion = null
    this.applied = false
    this.apply = opts.apply || (() => Promise.resolve())
    this.remote = opts.remote ?? null
    this.closed = false
    this.updates = true
    this.checkout = null
    const session = () => ({
      closed: false,
      close() {
        this.closed = true
        return Promise.resolve()
      }
    })
    // The drive as the updater's Hyperdrive has it: its core (a peer here by default, as the
    // sync waits for one), update({ wait }) that brings nothing longer, and its package.json
    this.drive = {
      core: Object.assign(new Emitter(), { peers: opts.peers || [{}], length: 0, fork: 0 }),
      blobs: { core: Object.assign(session(), { peers: [] }) },
      db: session(),
      cleared: [],
      clear: (key) => Promise.resolve(this.drive.cleared.push(key)),
      list: async function* (prefix) {
        yield { key: prefix + '/Contents/Info.plist' }
      },
      update: () => Promise.resolve(false),
      get: () =>
        this.remote instanceof Error
          ? Promise.reject(this.remote)
          : Promise.resolve(this.remote ? JSON.stringify({ version: this.remote }) : null)
    }
  }

  applyUpdate() {
    if (this.applied) return Promise.resolve()
    this.applied = true
    return this.apply()
  }

  close() {
    this.closed = true
    return Promise.resolve()
  }
}

function clockAndTimers() {
  const clock = { now: 1000 }
  const pending = new Set()
  const timers = {
    setTimeout: (fn, ms) => {
      const timer = { fn, at: clock.now + ms }
      pending.add(timer)
      return timer
    },
    clearTimeout: (timer) => pending.delete(timer)
  }
  // Runs the timers that are due by then
  const advance = async (ms) => {
    clock.now += ms
    for (const timer of [...pending]) {
      if (timer.at <= clock.now) {
        pending.delete(timer)
        await timer.fn()
      }
    }
  }
  return { clock, timers, pending, advance }
}

async function worker(
  t,
  { platform = 'darwin', app = true, record, opts = {}, fsp: f, extra = {} } = {}
) {
  const dir = await t.tmp()
  const appPath = app ? path.join(dir, 'Applications', 'Capy.app') : null
  if (app) await bundle(appPath, '1.0.7')
  if (record) await U.writeGuard(path.join(dir, 'storage', 'pear-runtime', U.GUARD), record)
  const { clock, timers, pending, advance } = clockAndTimers()
  const said = []
  const watched = []
  const updater = new FakeUpdater(opts)
  const pear = { opts, updater }
  const updates = new U.Updates({
    pear,
    platform,
    host: 'darwin-arm64',
    dir: path.join(dir, 'storage'),
    app: appPath,
    name: 'Capy.app',
    version: '1.0.7',
    fsp: f,
    now: () => clock.now,
    timers,
    onstatus: (status) => said.push(status),
    onwatch: (u) => watched.push(u),
    ...extra
  })
  updates.watch(updater)
  await updates.ready
  // Stages 1.0.8 as the updater would: next/<id>/by-arch/<host>/app/Capy.app
  const stage = async (version = '1.0.8', whole = true) => {
    const next = path.join(dir, 'storage', 'pear-runtime', 'next', '9.0')
    const staged = path.join(next, 'by-arch', 'darwin-arm64', 'app', 'Capy.app')
    await bundle(staged, whole ? version : 'other')
    const u = pear.updater
    u.next = next
    u.nextVersion = version
    u.updated = true
    u.emit('updated')
    return staged
  }
  return {
    dir,
    appPath,
    updates,
    updater,
    pear,
    clock,
    timers,
    pending,
    advance,
    said,
    watched,
    stage
  }
}

module.exports = { fsp, PLIST, bundle, FakeUpdater, worker }
