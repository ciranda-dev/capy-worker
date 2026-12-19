// Updates' methods for the chain: going on to the newest version, and the macOS it needs
const path = require('path')
const minos = require('./minos')
const {
  CHAIN_CHECK_MS,
  CHAIN_DOWNLOAD_MS,
  READ_MS,
  ahead,
  confirms,
  peersOf,
  within
} = require('./updates-drive')

module.exports = class UpdatesChain {
  constructor(updates) {
    this.updates = updates
  }

  // A newer version takes the place of the one downloading or staged: that updater is stopped and
  // a new one on the same store (whose open clears the staged files) downloads the newest. The
  // window hears 'updating' at once, so nothing offers the one that went
  _replace() {
    if (!this.updates.updater || this.updates.closed || this.updates.applying) return
    this.updates.watchdog.disarm()
    this.updates.replaced = true
    this.updates._again()
    this.updates.replaced = false
    this.updates.state = 'updating'
    this.updates.next = null
    this.updates.progress = null
    this.updates._say()
    this.updates.onreplace()
  }

  // ---- the chain, a launch right after an update going on to the newest
  // checking (the drive's newest version is read) → downloading → ready (main applies it and
  // relaunches) or off, with why: 'latest' (this is the newest), 'slow' (no answer, or no
  // download, in time), 'skipped' (the person opened Capy), 'held', 'store' or 'failed'. Off
  // stays off: the update then goes on as any other, offered in the card
  _chainTo(state, why = null) {
    const chain = this.updates.chain
    if (!chain || chain.state === 'off' || chain.state === state) return
    chain.state = state
    chain.why = why
    this.updates.timers.clearTimeout(this.updates._chainTimer)
    this.updates._chainTimer = null
    const ms =
      state === 'checking' ? CHAIN_CHECK_MS : state === 'downloading' ? CHAIN_DOWNLOAD_MS : 0
    if (ms) {
      this.updates._chainTimer = this.updates.timers.setTimeout(
        () => this.updates._chainTo('off', 'slow'),
        ms
      )
    }
    this.updates._say()
  }

  // The window's "Open Capy now": the update goes on in the card
  skipChain() {
    this.updates._chainTo('off', 'skipped')
  }

  // Whether the drive says, right now, that version is its newest: peers here, none with more,
  // and the version read at the length this store has (an append would have been read)
  _newestNow(updater, version) {
    const core = updater.drive.core
    const latest = this.updates.latest
    return (
      peersOf(core) > 0 &&
      confirms(core) &&
      !ahead(core) &&
      !!latest &&
      latest.length === core.length &&
      latest.version === version
    )
  }

  // Whether the drive's latest release has a build for this app (a file, or a bundle's files);
  // true when it can't tell, so the updater goes on as before
  // ---- the oldest macOS a new version takes (lib/minos.js)
  // Read on the update's drive, before anything downloads: the held reason, or null (not a Mac,
  // no app to update, no minimum said, or it can't be read now: the staged files say it later)
  async _tooOldOnDrive(updater, version) {
    if (this.updates.platform !== 'darwin' || !this.updates.app) return null
    try {
      const key = `/by-arch/${this.updates.host}/app/${this.updates.name}/Contents/Info.plist`
      const plist = await within(
        Promise.resolve(updater.drive.get(key, { timeout: READ_MS })),
        READ_MS,
        this.updates.timers
      )
      return this.updates._osHeld(version, plist)
    } catch {
      return null
    }
  }

  // Read from the staged files, before the swap
  async _tooOldStaged(updater) {
    if (this.updates.platform !== 'darwin') return null
    const staged = path.join(
      updater.next || '',
      'by-arch',
      this.updates.host,
      'app',
      this.updates.name
    )
    try {
      const plist = await this.updates.fsp.readFile(
        path.join(staged, 'Contents', 'Info.plist'),
        'utf8'
      )
      return this.updates._osHeld(updater.nextVersion || null, plist)
    } catch {
      return null
    }
  }

  _osHeld(version, plist) {
    const old = minos.tooOld({
      platform: this.updates.platform,
      minimum: minos.minimumOf(plist ? String(plist) : ''),
      system: this.updates.system
    })
    return old ? { reason: 'os-too-old', version, ...old } : null
  }

  // Held for good while this computer is what it is: not ready, never applied, no chain into it
  _holdForOs(held) {
    this.updates.held = held
    this.updates.staged = false
    this.updates.state = 'idle'
    this.updates.next = null
    this.updates.error = null
    this.updates.retryAt = null
    this.updates.timers.clearTimeout(this.updates._retry)
    this.updates.watchdog.disarm()
    this.updates._chainTo('off', 'held')
    this.updates._say()
  }

  async _hasBuild() {
    try {
      const drive = this.updates.updater.drive
      const prefix = `/by-arch/${this.updates.host}/app/${this.updates.name}`
      const look = async () => {
        if (await drive.entry(prefix)) return true
        for await (const entry of drive.list(prefix)) return !!entry
        return false
      }
      return await within(look(), 30000, this.updates.timers)
    } catch {
      return true
    }
  }
}
