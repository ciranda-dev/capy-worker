// Updates' methods that apply a downloaded version, and retry or recover
const path = require('path')
const { stuckStreams } = require('./stall')
const logged = require('./logged')
const {
  backoff,
  checksOut,
  failure,
  failureOf,
  keepPrevious,
  newer,
  noop,
  writeGuard
} = require('./updates-guard')
const { clearDownload, diskBytes, retire, within } = require('./updates-drive')

const APPLY_MS = 60 * 1000 // the swap is a rename; an MSIX install takes longer
const APPLY_MSIX_MS = 5 * 60 * 1000
const REFIND_MS = 30 * 1000 // asking the swarm again for the update's peers
const CLEAR_MS = 60 * 1000 // dropping a partial download's blocks

module.exports = class UpdatesApply {
  constructor(updates) {
    this.updates = updates
  }

  // Restart now: { ok: true } once the new version is in the app's place, or { ok: false,
  // reason, message, retryAt }. It never throws and never waits forever
  apply() {
    if (!this.updates.applying) {
      this.updates.applying = this._apply().finally(() => {
        this.updates.applying = null
      })
    }
    return this.updates.applying
  }

  async _apply() {
    this.updates.timers.clearTimeout(this.updates._retry)
    const before = this.updates.state
    this.updates.state = 'applying'
    this.updates._say()
    try {
      await this._install()
      this.updates.error = null
      this.updates.failures = 0
      this.updates.retryAt = null
      this.updates.state = 'installed'
      this.updates._say()
      return { ok: true }
    } catch (err) {
      // A version this computer can't run is held, not failed: nothing tries it again
      if (err?.reason === 'os-too-old') {
        this.updates._holdForOs(this.updates.held)
        const { version, min } = this.updates.held
        return { ok: false, reason: 'os-too-old', version, min }
      }
      return this.updates._failed(err, before)
    }
  }

  async _install() {
    const updater = this.updates.updater
    if (!this.updates.app || !updater?.bundled) throw failure('dev')
    if (!updater.updated || !updater.next) throw failure('not-ready')
    const place = await this.updates.place({ fresh: true })
    if (!place.writable) throw failure(place.reason)
    const version = updater.nextVersion
    const staged = path.join(updater.next, 'by-arch', this.updates.host, 'app', this.updates.name)
    const executable = this.updates.name.replace(/\.app$/, '')
    const whole = await checksOut({
      fsp: this.updates.fsp,
      platform: this.updates.platform,
      staged,
      version,
      executable
    })
    if (!whole) {
      this.updates.staged = false
      this.updates._again()
      throw failure('damaged')
    }
    // Never into a version that needs a newer macOS than this computer's
    const old = await this.updates._tooOldStaged(updater)
    if (old) {
      this.updates.held = old
      throw failure('os-too-old')
    }
    let previous = null
    try {
      previous = await keepPrevious({
        fsp: this.updates.fsp,
        platform: this.updates.platform,
        app: this.updates.app,
        previous: this.updates.previous
      })
    } catch (err) {
      // No copy to go back to (no room for one, say): the update still goes, unguarded
      this.updates.error = { ...failureOf(err), at: this.updates.now(), during: 'keep' }
    }
    updater.applied = false // the latch: a try that failed may run again
    const ms = this.updates.platform === 'win32' ? APPLY_MSIX_MS : APPLY_MS
    try {
      await within(updater.applyUpdate(), ms, this.updates.timers)
    } catch (err) {
      if (previous) {
        await this.updates.fsp.rm(previous, { recursive: true, force: true }).catch(noop)
      }
      throw err
    }
    // For the launch it brings: chain, how many launches in a row went on to a newer
    // version by themselves, and newest, this version when the drive said it is the newest now
    // (that launch then doesn't look again before its window shows)
    const record = {
      status: 'trial',
      version,
      from: this.updates.version,
      previous,
      failures: 0,
      launching: false,
      chain: this.updates.chain?.state === 'ready' ? this.updates.chain.hops + 1 : 0,
      newest: this.updates._newestNow(updater, version) ? version : null,
      at: this.updates.now()
    }
    await writeGuard(this.updates.guardFile, record, this.updates.fsp).catch(noop)
    this.updates.record = record
  }

  _failed(err, before) {
    const { reason, message } = failureOf(err)
    this.updates.failures++
    const wait = backoff(this.updates.failures)
    this.updates.retryAt = this.updates.now() + wait
    this.updates.error = {
      reason,
      message,
      at: this.updates.now(),
      during: 'apply',
      version: this.updates.next
    }
    this.updates.state = 'failed'
    this.updates._chainTo('off', 'failed') // the window opens, and its card says why
    this.updates.timers.clearTimeout(this.updates._retry)
    this.updates._retry = this.updates.timers.setTimeout(
      () => this.updates.retry(before).catch(logged('update retry')), // a timer's rejection stops the worker
      wait
    )
    this.updates._say()
    return { ok: false, reason, message, retryAt: this.updates.retryAt }
  }

  // After the backoff: the update is offered again once its files check out and the place can
  // take it (a moved app, room made on the disk); otherwise the next try waits longer
  async retry(before = 'ready') {
    if (this.updates.closed || this.updates.state !== 'failed') return
    this.updates.retryAt = null
    const updater = this.updates.updater
    const place = await this.updates.place({ fresh: true })
    if (!place.writable) return this.updates._failed(failure(place.reason), before)
    if (!updater?.updated) {
      this.updates.state = before === 'ready' ? 'idle' : before
      return this.updates._say()
    }
    const staged = path.join(updater.next, 'by-arch', this.updates.host, 'app', this.updates.name)
    const whole = await checksOut({
      fsp: this.updates.fsp,
      platform: this.updates.platform,
      staged,
      version: updater.nextVersion,
      executable: this.updates.name.replace(/\.app$/, '')
    })
    if (!whole) return this.updates._again()
    const old = await this.updates._tooOldStaged(updater)
    if (old) return this.updates._holdForOs(old)
    // A newer version came while this one waited: that one is downloaded instead
    if (this.updates.latest?.version && newer(this.updates.latest.version, updater.nextVersion)) {
      return this.updates._replace()
    }
    this.updates.staged = true
    this.updates.state = 'ready'
    this.updates._say()
  }

  // A new updater of the same class on the same store: it clears the staged files and stages the
  // update again, from the blocks the store holds (or from the peers). The old one is stopped
  // first: no check of its own again, and its sessions closed, which ends a read that hangs. Not
  // with its close(): the updater's drive closes the corestore it was given, and that one is the
  // store every room lives in
  _again() {
    const old = this.updates.updater
    if (!old || this.updates.closed) return
    stop(old)
    const fresh = new old.constructor(this.updates.pear.opts)
    this.updates.pear.updater = fresh
    this.updates.watch(fresh)
    this.updates.state = 'idle'
    this.updates.staged = null
    this.updates._say()
    retire(old).catch(noop)
  }

  // ---- a download that stopped
  async _sample() {
    return {
      got: this.updates.got,
      disk: await diskBytes(this.updates.fsp, path.join(this.updates.dir, 'pear-runtime', 'next')),
      peers: this.updates.progress?.peers ?? this.updates.peers,
      bytes: this.updates.progress?.bytes ?? 0
    }
  }

  // One step of the watchdog's (lib/stall.js)
  async recover(step) {
    const updater = this.updates.updater
    if (!updater || this.updates.closed) return
    if (step === 'peers') {
      const drive = updater.drive
      const streams = stuckStreams([drive.core, drive.blobs?.core])
      for (const stream of streams) stream.destroy()
      this.updates.dropped += streams.length
      await within(
        Promise.resolve().then(this.updates.refind),
        REFIND_MS,
        this.updates.timers
      ).catch(noop)
      return
    }
    if (step === 'restart') {
      stop(updater)
      await within(
        clearDownload(updater, this.updates.host, this.updates.name),
        CLEAR_MS,
        this.updates.timers
      ).catch(noop)
    }
    this.updates._again()
  }
}

// An updater that won't be used again: no check of its own from now on
function stop(updater) {
  updater.updates = false
}
