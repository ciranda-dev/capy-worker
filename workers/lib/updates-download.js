const path = require('path')
const logged = require('./logged')
const { READ_MS, ahead, confirms, peersOf, within } = require('./updates-drive')
const { checksOut, failureOf, newer } = require('./updates-guard')

const RECENT_BOOT = 60 * 1000
const SYNC_MS = 30 * 1000
const SYNC_ASKS = 8
const LOOK_MS = 15 * 1000
const AHEAD_MS = 60 * 1000

module.exports = class UpdatesDownload {
  constructor(updates) {
    this.updates = updates
  }

  async _sync(updater) {
    const drive = updater.drive
    const core = drive.core
    let aheadSince = null
    while (this._following(updater)) {
      if (peersOf(core) > 0) {
        await this.updates._catchUp(drive)
        if (!this._following(updater)) return null
        const waiting = ahead(core)
        if (!waiting) aheadSince = null
        else if (aheadSince === null) aheadSince = this.updates.mono()
        if ((!waiting || this.updates.mono() - aheadSince >= AHEAD_MS) && confirms(core)) {
          const length = core.length
          const version = await this._versionAt(drive)
          if (!this._following(updater)) return null
          if (core.length !== length) continue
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

  watch(updater) {
    this.updates._unwatch()
    this.updates.updater = updater
    this.updates._wake()
    this.updates._seen = 0
    this.updates.rate.reset()
    const core = updater.drive.core
    const on = {
      updating: () => {
        this.updates.state = 'updating'
        this.updates.checkedAt = this.updates.now()
        this.updates.next = null
        this.updates.watchdog.arm()
        this.updates._say()
        this._downloading(updater).catch(logged('update version'))
      },
      progress: (stats) => {
        const download = stats?.download || {}
        const progress = download.progress || 0
        const bytes = download.bytes || 0
        if (bytes > this.updates._seen) this.updates.got += bytes - this.updates._seen
        if (bytes < this.updates._seen) this.updates.rate.reset()
        this.updates._seen = bytes
        const said = this.updates.progress?.percent
        const total = progress > 0 ? Math.round(bytes / progress) : 0
        const { speed, left } = this.updates.rate.read(bytes, total, this.updates.mono())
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
        this.updates.got++
      },
      updated: () => {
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
        if (this.updates.mono() - this.updates.startedAt > RECENT_BOOT) {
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

  async _check(updater) {
    const whole = await checksOut({
      fsp: this.updates.fsp,
      platform: this.updates.platform,
      staged: path.join(updater.next || '', 'by-arch', this.updates.host, 'app', this.updates.name),
      version: updater.nextVersion,
      executable: this.updates.name.replace(/\.app$/, '')
    })
    const old = whole ? await this.updates._tooOldStaged(updater) : null
    if (this.updates.updater !== updater || this.updates.closed) return
    if (old) return this.updates._holdForOs(old)
    this.updates.staged = whole
    if (this.updates.chain?.state === 'downloading' && this.updates.state === 'ready') {
      if (whole) this.updates._chainTo('ready')
      else return this.updates._replace()
    }
    this.updates._say()
  }
}
