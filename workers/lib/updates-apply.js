const path = require('path')
const { stuckStreams } = require('./stall')
const logged = require('./logged')
const { FAILED_WAIT } = require('./autoupdate')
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

const APPLY_MS = 60 * 1000
const APPLY_MSIX_MS = 5 * 60 * 1000
const REFIND_MS = 30 * 1000
const CLEAR_MS = 60 * 1000

module.exports = class UpdatesApply {
  constructor(updates) {
    this.updates = updates
  }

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
      this.updates.failedWait = false
      this.updates.timers.clearTimeout(this.updates._failedWait)
      this.updates.state = 'installed'
      this.updates._say()
      return { ok: true }
    } catch (err) {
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
      this.updates.error = { ...failureOf(err), at: this.updates.now(), during: 'keep' }
    }
    updater.applied = false
    const ms = this.updates.platform === 'win32' ? APPLY_MSIX_MS : APPLY_MS
    try {
      await within(updater.applyUpdate(), ms, this.updates.timers)
    } catch (err) {
      if (previous) {
        await this.updates.fsp.rm(previous, { recursive: true, force: true }).catch(noop)
      }
      throw err
    }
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
    this.updates.failedWait = true
    this.updates.timers.clearTimeout(this.updates._failedWait)
    this.updates._failedWait = this.updates.timers.setTimeout(() => {
      this.updates.failedWait = false
      this.updates._say()
    }, FAILED_WAIT)
    this.updates.state = 'failed'
    this.updates._chainTo('off', 'failed')
    this.updates.timers.clearTimeout(this.updates._retry)
    this.updates._retry = this.updates.timers.setTimeout(
      () => this.updates.retry(before).catch(logged('update retry')),
      wait
    )
    this.updates._say()
    return { ok: false, reason, message, retryAt: this.updates.retryAt }
  }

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
    if (this.updates.latest?.version && newer(this.updates.latest.version, updater.nextVersion)) {
      return this.updates._replace()
    }
    this.updates.staged = true
    this.updates.state = 'ready'
    this.updates._say()
  }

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

  async _sample() {
    return {
      got: this.updates.got,
      disk: await diskBytes(this.updates.fsp, path.join(this.updates.dir, 'pear-runtime', 'next')),
      peers: this.updates.progress?.peers ?? this.updates.peers,
      bytes: this.updates.progress?.bytes ?? 0
    }
  }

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

function stop(updater) {
  updater.updates = false
}
