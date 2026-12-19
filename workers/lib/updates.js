// Updates that never need a reinstall. Shared by the worker, which downloads and
// applies an update with pear-runtime's updater, and the main process, which watches the first
// launches of a new version and puts the previous one back when it doesn't start. Both read and
// write one small file next to the updater's own, `<dir>/pear-runtime/update-guard.json`.
//
// What it adds to the updater (node_modules/pear-runtime-updater):
// - where the app is and whether the swap can happen there, checked at launch (placeOf), so an
//   update that can't land isn't downloaded and the window says what to do instead;
// - the apply inside a try/catch with a timeout, a failure the window can put in words
//   (failureOf), and a retry by itself with backoff. The updater's `applied` latch is set before
//   its swap, so a failed apply would never run again in that process: Updates sets it back,
//   and when the staged files don't check out it makes a new updater (the same class, on the
//   same store), which stages the update again from the blocks the store already holds (the
//   old one is stopped by closing its own sessions, never with its close(), which closes the
//   store the rooms live in);
// - a download that stops starts again by itself (lib/stall.js): a watchdog sees no bytes
//   come and recovers step by step (the stuck connections dropped and the peers asked for again,
//   a new updater on the same store, the partial download dropped);
// - the previous app kept before the swap (a clone on macOS, a hard link on Linux), so a new
//   version that doesn't boot twice in a row is swapped back (the guard: onLaunch, onBooted,
//   onBootFailed, rollback). Windows' MSIX is installed by the system, which keeps no previous
//   package to go back to: there the guard only counts and reports;
// - one restart reaches the newest version. The updater's first check at launch read the
//   drive at whatever length this store held from an earlier run (its drive.update() waits for
//   peers only while findingPeers() is pending, and nothing calls it), and offered that version;
//   a newer one that came while one was downloading queued behind it, and each was offered in
//   turn. Now skipUpdate waits until the drive is at the newest length its peers have (_sync),
//   a newer version that arrives while one downloads or is ready takes its place (_replace), the
//   window hears 'updated' only from here (onoffer), and a launch right after an update into a
//   version that still isn't the newest goes on to the newest by itself, on the splash, before
//   the rooms show (the chain: at most CHAIN_MAX launches in a row, never on Windows);
// - a version this computer can't run is never offered nor applied (lib/minos.js): on a
//   Mac, the new app's Info.plist says the oldest macOS it takes, read on the update's drive
//   before anything downloads, and again from the staged files before the swap; one that needs a
//   newer macOS is held ('os-too-old', with `min`), and the card says so.

const fs = require('fs')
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

// ...and a launch right after an update, into a version that isn't the newest (the chain)
const CHAIN_MAX = 2 // launches in a row that may go on to a newer version by themselves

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
    timers = { setTimeout, clearTimeout },
    onstatus = noop,
    onwatch = noop,
    refind = () => Promise.resolve(),
    online = () => true,
    onstall = noop,
    stall = {},
    enabled = true,
    // An update the window may offer (its version), and one that gave way to a newer one
    onoffer = noop,
    onreplace = noop,
    // The kernel's release (os.release()) and where macOS says its version, for the oldest
    // macOS a new version takes (lib/minos.js)
    release = null,
    systemPlist = minos.SYSTEM_PLIST
  }) {
    this._download = new UpdatesDownload(this)
    this._chain = new UpdatesChain(this)
    this._installer = new UpdatesApply(this)
    this.pear = pear
    // whether this worker looks for updates at all (main starts it with them off in dev, and for
    // a snap or a flatpak, which their stores update): the window says "Up to date" only after
    // a check, never as a default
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
    this.timers = timers
    this.onstatus = onstatus
    this.guardFile = path.join(dir, 'pear-runtime', GUARD)
    this.previous = path.join(dir, 'pear-runtime', 'previous', name)
    this.startedAt = now()
    this.state = 'idle'
    this.next = null
    this.staged = null // the downloaded build checks out (checksOut): true, false, or not known
    this.progress = null
    this.rate = new Rate() // the download's speed and time left, measured from its bytes
    this.checkedAt = null
    this.nextCheckAt = null
    this.peers = 0
    this.peersAt = null
    this.failures = 0
    this.retryAt = null
    this.error = null
    this.held = null
    this.record = null
    this.updater = null
    this.applying = null
    this._place = null
    this._retry = null
    this._unwatch = noop
    this.closed = false
    // What came since the download began (bytes and files, only ever growing), and the
    // watchdog that looks at it
    this.refind = refind
    this.onstall = onstall
    this.got = 0
    this._seen = 0
    this.dropped = 0
    // The drive's newest length its peers have, and the version read there ({ length,
    // version, at }); what the window may offer, and a newer version taking the place of one
    this.latest = null
    this.onoffer = onoffer
    this.onreplace = onreplace
    this.replaced = false // the download now starts over with another version (main.js's bar)
    this.chain = null // a launch right after an update going on to the newest (_load)
    this.release = release
    this.systemPlist = systemPlist
    this.system = null // this computer's macOS ('26.1'), read in _load; null elsewhere
    this._chainTimer = null
    this._wakers = new Set()
    this._looking = null
    this._lookAgain = false
    this.watchdog = new Watchdog({
      sample: () => this._sample(),
      recover: (step) => this.recover(step),
      online,
      now,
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
    // This launch is right after an update (the guard's trial of this version, written
    // by the apply that brought it): if the drive has a newer one still, it is downloaded and
    // applied now, on the splash, with no second click. Not when the apply knew this version was
    // the newest (its drive had peers and nothing more), never more than CHAIN_MAX launches in a
    // row (the apply counts them in the record), never in dev, and never on Windows, where the
    // MSIX registers only once Capy has quit and nothing opens it again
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
      error: this.error,
      held: this.held,
      stall: this.watchdog.status(),
      // The version read at the drive's newest length, when, and whether it is newer than
      // this one: Settings → About says "Up to date" only from it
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

  // The updater's skipUpdate: it runs at the start of every check, so it is when the app last
  // looked. A version that didn't start here, or a place the app can't update from, holds the
  // download (the latest version is read from the update's drive, a small file)
  async skip() {
    const updater = this.updater
    this.checkedAt = this.now()
    this.nextCheckAt = null
    this._say()
    await this.ready
    const place = await this.place()
    // A snap or a flatpak gets its updates from its store: nothing is downloaded here, not even
    // pear-runtime-updater's prefetch of the version it runs (main starts its worker with updates
    // off; this holds if one runs with them on)
    if (place.reason === 'store') {
      this._chainTo('off', 'store')
      return true
    }
    if (!updater) return false
    // The updater reads the drive right after this, at the length this store holds; it
    // goes on only once that is the newest length its peers have, and the version there is read
    const latest = await this._sync(updater)
    if (!latest) return true // closed, or this updater was replaced meanwhile
    const remote = latest.version
    // An AppImage looks too, since Capy on Linux comes from Flathub and the Snap Store
    // after 1.0.11 and a release without an AppImage would be the updater's 'update not found'
    const appimage = place.kind === 'appimage'
    const coming = !!remote && newer(remote, this.version)
    const held =
      heldFor({ record: this.record, place, remote, current: this.version }) ||
      (appimage && coming && !(await this._hasBuild())
        ? { reason: 'store-only', version: remote }
        : null) ||
      // A version that needs a newer macOS than this one is never downloaded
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
    // The newest is the one already staged: a check after another append would download it again,
    // and say so
    if (updater.updated && updater.length === latest.length) return true
    return false
  }

  close() {
    this.closed = true
    this.timers.clearTimeout(this._retry)
    this.timers.clearTimeout(this._chainTimer)
    this.watchdog.close()
    this._unwatch()
    this._wake() // a check waiting for the drive's peers ends, so the updater's close isn't held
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
