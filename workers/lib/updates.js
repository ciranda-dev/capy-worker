const fs = require('fs')
const { performance } = require('perf_hooks')
const UpdatesDownload = require('./updates-download')
const UpdatesChain = require('./updates-chain')
const UpdatesApply = require('./updates-apply')
const path = require('path')
const { Watchdog } = require('./stall')
const { Rate } = require('./rate')
const minos = require('./minos')
const {
  GUARD,
  heldFor,
  newer,
  readGuard,
  BACKOFF,
  BOOT_MS,
  BOOT_TRIES,
  backoff,
  failureOf,
  failure,
  checksOut,
  plistVersion,
  keepPrevious,
  rollback,
  onLaunch,
  onBooted,
  onBootFailed,
  onQuit,
  rolledBack,
  writeGuard,
  noop
} = require('./updates-guard')
const {
  inspectPlace,
  LOW_DISK,
  PLACE_REASONS,
  placeOf,
  LINUX_APP,
  linuxApp,
  linuxTarget,
  moveDecision
} = require('./updates-place')
const {
  CHAIN_CHECK_MS,
  CHAIN_DOWNLOAD_MS,
  retire,
  clearDownload,
  diskBytes,
  ahead,
  confirms
} = require('./updates-drive')

const CHAIN_MAX = 2

class Updates {
  constructor({
    pear,
    platform,
    host,
    dir,
    app,
    name,
    version,
    env = {},
    fsp = fs.promises,
    now = Date.now,
    mono = () => performance.now(),
    timers = { setTimeout, clearTimeout },
    onstatus = noop,
    onwatch = noop,
    refind = () => Promise.resolve(),
    online = () => true,
    onstall = noop,
    stall = {},
    enabled = true,
    onoffer = noop,
    onreplace = noop,
    release = null,
    systemPlist = minos.SYSTEM_PLIST
  }) {
    this._download = new UpdatesDownload(this)
    this._chain = new UpdatesChain(this)
    this._installer = new UpdatesApply(this)
    this.pear = pear
    this.enabled = enabled
    this.platform = platform
    this.host = host
    this.dir = dir
    this.app = app
    this.name = name
    this.version = version
    this.env = env
    this.onwatch = onwatch
    this.fsp = fsp
    this.now = now
    this.mono = mono
    this.timers = timers
    this.onstatus = onstatus
    this.guardFile = path.join(dir, 'pear-runtime', GUARD)
    this.previous = path.join(dir, 'pear-runtime', 'previous', name)
    this.startedAt = mono()
    this.state = 'idle'
    this.next = null
    this.staged = null
    this.progress = null
    this.rate = new Rate()
    this.checkedAt = null
    this.nextCheckAt = null
    this.peers = 0
    this.peersAt = null
    this.failures = 0
    this.retryAt = null
    this.failedWait = false
    this.error = null
    this.held = null
    this.record = null
    this.updater = null
    this.applying = null
    this._place = null
    this._retry = null
    this._failedWait = null
    this._unwatch = noop
    this.closed = false
    this.refind = refind
    this.onstall = onstall
    this.got = 0
    this._seen = 0
    this.dropped = 0
    this.latest = null
    this.onoffer = onoffer
    this.onreplace = onreplace
    this.replaced = false
    this.chain = null
    this.release = release
    this.systemPlist = systemPlist
    this.system = null
    this._chainTimer = null
    this._wakers = new Set()
    this._looking = null
    this._lookAgain = false
    this.watchdog = new Watchdog({
      sample: () => this._sample(),
      recover: (step) => this.recover(step),
      online,
      now,
      mono,
      timers,
      onchange: () => this._say(),
      onreport: (report) => this.onstall({ ...report, dropped: this.dropped }),
      ...stall
    })
    this.ready = this._load()
  }

  async _load() {
    this.system = await minos.systemOf({
      platform: this.platform,
      fsp: this.fsp,
      release: this.release,
      plist: this.systemPlist
    })
    this.record = await readGuard(this.guardFile, this.fsp)
    if (this.record?.status === 'rolled-back' && this.record.from === this.version) {
      this.held = { reason: 'rolled-back', version: this.record.version, from: this.record.from }
    }
    const record = this.record
    const hops = Number(record?.chain) || 0
    if (
      this.enabled &&
      this.app &&
      this.platform !== 'win32' &&
      record?.status === 'trial' &&
      record.version === this.version &&
      record.newest !== this.version &&
      hops < CHAIN_MAX
    ) {
      this.chain = { state: null, hops, version: null, why: null }
      this._chainTo('checking')
    }
  }

  place({ fresh = false } = {}) {
    if (!this._place || fresh) {
      this._place = inspectPlace({
        platform: this.platform,
        app: this.app,
        dir: this.dir,
        env: this.env,
        fsp: this.fsp
      }).then((place) => {
        this.where = place
        this._say()
        return place
      })
    }
    return this._place
  }

  status() {
    return {
      enabled: this.enabled,
      version: this.version,
      place: this.where || null,
      state: this.state,
      next: this.next,
      staged: this.staged,
      progress: this.state === 'updating' ? this.progress : null,
      checkedAt: this.checkedAt,
      nextCheckAt: this.nextCheckAt,
      peers: this.peers,
      peersAt: this.peersAt,
      failures: this.failures,
      retryAt: this.retryAt,
      failedWait: this.failedWait,
      error: this.error,
      held: this.held,
      stall: this.watchdog.status(),
      latest: this.latest
        ? {
            version: this.latest.version,
            at: this.latest.at,
            newer: !!this.latest.version && newer(this.latest.version, this.version)
          }
        : null,
      chain: this.chain
        ? { state: this.chain.state, version: this.chain.version, why: this.chain.why }
        : null
    }
  }

  _say() {
    if (!this.closed) this.onstatus(this.status())
  }

  async skip() {
    const updater = this.updater
    this.checkedAt = this.now()
    this.nextCheckAt = null
    this._say()
    await this.ready
    const place = await this.place()
    if (place.reason === 'store') {
      this._chainTo('off', 'store')
      return true
    }
    if (!updater) return false
    const latest = await this._sync(updater)
    if (!latest) return true
    const remote = latest.version
    const appimage = place.kind === 'appimage'
    const coming = !!remote && newer(remote, this.version)
    const held =
      heldFor({ record: this.record, place, remote, current: this.version }) ||
      (appimage && coming && !(await this._hasBuild())
        ? { reason: 'store-only', version: remote }
        : null) ||
      (coming ? await this._tooOldOnDrive(updater, remote) : null)
    if (held) {
      this.held = held
      this.watchdog.disarm()
      this._chainTo('off', 'held')
      this._say()
      return true
    }
    if (this.held?.reason !== 'rolled-back') this.held = null
    if (this.chain?.state === 'checking') {
      if (remote && newer(remote, this.version)) {
        this.chain.version = remote
        this._chainTo('downloading')
      } else {
        this._chainTo('off', 'latest')
      }
    }
    if (updater.updated && updater.length === latest.length) return true
    return false
  }

  close() {
    this.closed = true
    this.timers.clearTimeout(this._retry)
    this.timers.clearTimeout(this._failedWait)
    this.timers.clearTimeout(this._chainTimer)
    this.watchdog.close()
    this._unwatch()
    this._wake()
  }

  _sync(updater) {
    return this._download._sync(updater)
  }

  _catchUp(drive) {
    return this._download._catchUp(drive)
  }

  _wait(core, ms) {
    return this._download._wait(core, ms)
  }

  _wake() {
    return this._download._wake()
  }

  _look(updater) {
    return this._download._look(updater)
  }

  watch(updater) {
    return this._download.watch(updater)
  }

  _check(updater) {
    return this._download._check(updater)
  }

  _replace() {
    return this._chain._replace()
  }

  _chainTo(state, why) {
    return this._chain._chainTo(state, why)
  }

  skipChain() {
    return this._chain.skipChain()
  }

  woke() {
    this.watchdog.woke()
  }

  _newestNow(updater, version) {
    return this._chain._newestNow(updater, version)
  }

  _tooOldOnDrive(updater, version) {
    return this._chain._tooOldOnDrive(updater, version)
  }

  _tooOldStaged(updater) {
    return this._chain._tooOldStaged(updater)
  }

  _osHeld(version, plist) {
    return this._chain._osHeld(version, plist)
  }

  _holdForOs(held) {
    return this._chain._holdForOs(held)
  }

  _hasBuild() {
    return this._chain._hasBuild()
  }

  apply() {
    return this._installer.apply()
  }

  _failed(err, before) {
    return this._installer._failed(err, before)
  }

  retry(before) {
    return this._installer.retry(before)
  }

  _again() {
    return this._installer._again()
  }

  _sample() {
    return this._installer._sample()
  }

  recover(step) {
    return this._installer.recover(step)
  }
}

module.exports = {
  GUARD,
  BACKOFF,
  BOOT_MS,
  BOOT_TRIES,
  LOW_DISK,
  PLACE_REASONS,
  CHAIN_MAX,
  CHAIN_CHECK_MS,
  CHAIN_DOWNLOAD_MS,
  newer,
  backoff,
  placeOf,
  inspectPlace,
  failureOf,
  failure,
  checksOut,
  plistVersion,
  keepPrevious,
  rollback,
  onLaunch,
  onBooted,
  onBootFailed,
  onQuit,
  rolledBack,
  heldFor,
  readGuard,
  writeGuard,
  LINUX_APP,
  linuxApp,
  linuxTarget,
  moveDecision,
  retire,
  clearDownload,
  diskBytes,
  ahead,
  confirms,
  Updates
}
