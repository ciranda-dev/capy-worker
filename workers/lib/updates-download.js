// Updates' methods that find, follow and download a new version
const path = require('path')
const logged = require('./logged')
const { READ_MS, ahead, confirms, peersOf, within } = require('./updates-drive')
const { checksOut, failureOf, newer } = require('./updates-guard')

const RECENT_BOOT = 60 * 1000 // the updater checks at once after a drive append this soon
// The drive's newest length, as its peers have it
const SYNC_MS = 30 * 1000 // one ask of the peers for a longer length, at most
const SYNC_ASKS = 8 // asks in a row while each one brings a longer length
const LOOK_MS = 15 * 1000 // with no peer yet, or nothing read, how often it looks again anyway
const AHEAD_MS = 60 * 1000 // a peer that says it has more and never sends it is let be after this

module.exports = class UpdatesDownload {
  constructor(updates) {
    this.updates = updates
  }

  // ---- the drive's newest length, and a newer version taking the place of another
  // The drive at the newest length its peers have, and the version there: this.latest, or null
  // once this updater isn't the one followed any more (or Updates closed). It waits for a peer
  // for as long as it takes: with none, nothing says which version is the newest
  async _sync(updater) {
    const drive = updater.drive
    const core = drive.core
    let aheadSince = null
    while (this._following(updater)) {
      if (peersOf(core) > 0) {
        await this.updates._catchUp(drive)
        if (!this._following(updater)) return null
        // A peer that said it has more: that comes as an append (Hypercore upgrades by itself),
        // unless it never does, and then what the others have is the newest
        const waiting = ahead(core)
        if (!waiting) aheadSince = null
        else if (aheadSince === null) aheadSince = this.updates.now()
        // ...and one that has at least what this store has says it: a peer with less (an app that
        // just started) tells nothing of the newest
        if ((!waiting || this.updates.now() - aheadSince >= AHEAD_MS) && confirms(core)) {
          const length = core.length
          const version = await this._versionAt(drive)
          if (!this._following(updater)) return null
          if (core.length !== length) continue // it grew meanwhile: read again
          if (version !== undefined) {
            this.updates.latest = { length, version, at: this.updates.now() }
            this.updates._say()
            return this.updates.latest
          }
        }
      }
      await this.updates._wait(core, LOOK_MS)
    }
    return null
  }

  // drive.update({ wait: true }) is true when a peer gave a longer length and false once none of
  // the ones here has one (the docs' way to wait for the peers): asked again while it brings more
  async _catchUp(drive) {
    for (let i = 0; i < SYNC_ASKS; i++) {
      let grew = false
      try {
        grew = await within(
          Promise.resolve(drive.update({ wait: true })),
          SYNC_MS,
          this.updates.timers
        )
      } catch {
        return
      }
      if (!grew) return
    }
  }

  // The version in the package.json of a drive (or of a checkout of one) as it is now: null when
  // it has none, undefined when it can't be read now (it is read again later)
  async _versionAt(drive) {
    let manifest = null
    try {
      manifest = await drive.get('/package.json', { timeout: READ_MS })
    } catch {
      return undefined
    }
    try {
      return manifest ? JSON.parse(manifest).version || null : null
    } catch {
      return null
    }
  }

  _following(updater) {
    return !this.updates.closed && this.updates.updater === updater
  }

  // Until something may have changed: a peer, an append, another updater or the close, or ms
  _wait(core, ms) {
    return new Promise((resolve) => {
      let timer = null
      const done = () => {
        this.updates.timers.clearTimeout(timer)
        core.removeListener('peer-add', done)
        core.removeListener('append', done)
        this.updates._wakers.delete(done)
        resolve()
      }
      timer = this.updates.timers.setTimeout(done, ms)
      core.on('peer-add', done)
      core.on('append', done)
      this.updates._wakers.add(done)
    })
  }

  _wake() {
    for (const done of [...this.updates._wakers]) done()
  }

  // The drive grew: a version newer than the one downloading, or staged and offered, takes its
  // place at once, so the window only ever offers the newest and one restart applies it. One look
  // at a time; an append during one looks again after it
  async _appended(updater) {
    if (this.updates._looking === updater) {
      this.updates._lookAgain = true
      return
    }
    this.updates._looking = updater
    try {
      do {
        this.updates._lookAgain = false
        await this.updates._look(updater)
      } while (this.updates._lookAgain && this._following(updater))
    } finally {
      if (this.updates._looking === updater) this.updates._looking = null
    }
  }

  async _look(updater) {
    if (!this._following(updater)) return
    const core = updater.drive.core
    const length = core.length
    const version = await this._versionAt(updater.drive)
    if (!this._following(updater) || version === undefined || core.length !== length) return
    this.updates.latest = { length, version, at: this.updates.now() }
    const busy = this.updates.state === 'updating' || this.updates.state === 'ready'
    if (busy && this.updates.next && version && newer(version, this.updates.next)) {
      return this.updates._replace()
    }
    this.updates._say()
  }

  // The version this updater downloads, read from the checkout it mirrors (the updater read it
  // there a moment ago): what Settings → About says it downloads, and what a newer one replaces
  async _downloading(updater) {
    const checkout = updater.checkout
    const version = checkout ? await this._versionAt(checkout) : undefined
    if (!this._following(updater) || this.updates.state !== 'updating' || !version) return
    this.updates.next = version
    if (this.updates.chain?.state === 'downloading') this.updates.chain.version = version
    if (this.updates.latest?.version && newer(this.updates.latest.version, version)) {
      return this.updates._replace()
    }
    this.updates._say()
  }

  // Follows an updater: the one pear-runtime made, or one made again after a bad download
  watch(updater) {
    this.updates._unwatch()
    this.updates.updater = updater
    this.updates._wake() // a wait of the updater before this one ends
    this.updates._seen = 0
    this.updates.rate.reset()
    const core = updater.drive.core
    const on = {
      updating: () => {
        this.updates.state = 'updating'
        this.updates.checkedAt = this.updates.now()
        this.updates.next = null // until the version it downloads is read (_downloading)
        this.updates.watchdog.arm()
        this.updates._say()
        this._downloading(updater).catch(logged('update version'))
      },
      progress: (stats) => {
        const download = stats?.download || {}
        const progress = download.progress || 0
        const bytes = download.bytes || 0
        // The mirror's count starts again with each check: only what grows counts as come
        if (bytes > this.updates._seen) this.updates.got += bytes - this.updates._seen
        if (bytes < this.updates._seen) this.updates.rate.reset()
        this.updates._seen = bytes
        const said = this.updates.progress?.percent
        const total = progress > 0 ? Math.round(bytes / progress) : 0
        const { speed, left } = this.updates.rate.read(bytes, total, this.updates.now())
        this.updates.progress = {
          percent: Math.floor(progress * 100),
          bytes,
          total,
          speed: speed || 0,
          left,
          peers: stats?.peers || 0
        }
        if (this.updates.progress.percent !== said) this.updates._say()
      },
      delta: () => {
        this.updates.got++ // a file written: the mirror moved, even from blocks the store had
      },
      updated: () => {
        // Offered only when it is the newest the drive knows; a newer one that came while
        // it downloaded takes its place instead, and this one is never offered
        const version = updater.nextVersion || null
        if (
          version &&
          this.updates.latest?.version &&
          newer(this.updates.latest.version, version)
        ) {
          return this.updates._replace()
        }
        this.updates.state = 'ready'
        this.updates.next = version
        this.updates.progress = null
        this.updates.staged = null
        this.updates.watchdog.disarm({ done: true })
        this.updates._say()
        this.updates.onoffer(version)
        this.updates._check(updater)
      },
      error: (err) => {
        this.updates.error = { ...failureOf(err), at: this.updates.now(), during: 'check' }
        if (this.updates.state === 'updating') this.updates.state = 'idle'
        if (
          this.updates.chain?.state === 'checking' ||
          this.updates.chain?.state === 'downloading'
        ) {
          this.updates._chainTo('off', 'failed')
        }
        this.updates._say()
      },
      append: () => {
        this._appended(updater).catch(logged('update append'))
      },
      scheduled: (delay) => {
        // Soon after launch the updater checks at once; later it waits a random delay
        if (this.updates.now() - this.updates.startedAt > RECENT_BOOT) {
          this.updates.nextCheckAt = this.updates.now() + delay
        }
        this.updates._say()
      },
      peers: () => {
        this.updates.peers = core.peers?.length || 0
        if (this.updates.peers > 0) this.updates.peersAt = this.updates.now()
        this.updates._say()
      }
    }
    updater.on('updating', on.updating)
    updater.on('updating-progress', on.progress)
    updater.on('updating-delta', on.delta)
    updater.on('updated', on.updated)
    updater.on('error', on.error)
    updater.on('update-scheduled', on.scheduled)
    core.on('peer-add', on.peers)
    core.on('peer-remove', on.peers)
    core.on('append', on.append)
    on.peers()
    this.updates.onwatch(updater)
    this.updates._unwatch = () => {
      updater.removeListener('updating', on.updating)
      updater.removeListener('updating-progress', on.progress)
      updater.removeListener('updating-delta', on.delta)
      updater.removeListener('updated', on.updated)
      updater.removeListener('error', on.error)
      updater.removeListener('update-scheduled', on.scheduled)
      core.removeListener('peer-add', on.peers)
      core.removeListener('peer-remove', on.peers)
      core.removeListener('append', on.append)
    }
  }

  // Whether the staged build checks out, said in the status (an update that restarts by itself
  // waits for it, workers/lib/autoupdate.js); Restart now checks again anyway
  async _check(updater) {
    const whole = await checksOut({
      fsp: this.updates.fsp,
      platform: this.updates.platform,
      staged: path.join(updater.next || '', 'by-arch', this.updates.host, 'app', this.updates.name),
      version: updater.nextVersion,
      executable: this.updates.name.replace(/\.app$/, '')
    })
    // One that needs a newer macOS (the drive's own Info.plist didn't say so in time) is
    // held, not ready: nothing restarts into it
    const old = whole ? await this.updates._tooOldStaged(updater) : null
    if (this.updates.updater !== updater || this.updates.closed) return
    if (old) return this.updates._holdForOs(old)
    this.updates.staged = whole
    // The chain's download is there and whole: main applies it (lib/autoupdate.js#chainDue). One
    // that isn't whole is staged again, with nobody to press anything
    if (this.updates.chain?.state === 'downloading' && this.updates.state === 'ready') {
      if (whole) this.updates._chainTo('ready')
      else return this.updates._replace()
    }
    this.updates._say()
  }
}
