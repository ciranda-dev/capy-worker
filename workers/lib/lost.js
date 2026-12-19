const Autobase = require('autobase')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')

const WRITTEN = 'capy/written'
const LOOKUP_MS = 2000
const FETCH_MS = 10000

async function recordedLength(base) {
  if (!base.opened || base.closing || !base.system || !base.local) return 0
  let info = null
  try {
    info = await base.system.get(base.local.key, { timeout: LOOKUP_MS })
  } catch {
    return 0
  }
  return info && Number.isSafeInteger(info.length) ? info.length : 0
}

async function writtenOf(core) {
  try {
    const value = await core.getUserData(WRITTEN)
    return value ? c.decode(c.uint, value) : 0
  } catch {
    return 0
  }
}

// The tail this writer lost, back from a member before Autobase opens: Autobase keeps the local
// core in an atomic session whose next flush would put the shorter length back
async function fetchLost(local, swarm) {
  const written = await writtenOf(local)
  if (written <= local.length || !swarm) return
  const { referrer } = await Autobase.getUserData(local)
  const looking = swarm.join(crypto.discoveryKey(referrer || local.key), { server: false })
  const range = local.download({ start: local.length, end: written })
  let timer = null
  const late = new Promise((resolve) => (timer = setTimeout(resolve, FETCH_MS)))
  try {
    await Promise.race([range.done().catch(noop), late])
  } finally {
    clearTimeout(timer)
    range.destroy()
    await looking.destroy()
  }
}

class Base extends Autobase {
  constructor(store, bootstrap, handlers) {
    super(store, bootstrap, handlers)
    this.lost = 0
    this.lostMessage = 'This device misses what it last wrote here'
    this._written = -1
    this.held = false
    this._askedBack = false
    this._counting = null
    this._recount = false
    this.on('update', () => this._afterUpdate())
  }

  _afterUpdate() {
    if (this._counting) {
      this._recount = true
      return
    }
    this._counting = this.checkLost()
      .catch(noop)
      .then(() => {
        this._counting = null
        if (!this._recount) return
        this._recount = false
        this._afterUpdate()
      })
  }

  get canWrite() {
    return this.writable && !this.held
  }

  async checkLost() {
    if (this.appending || !this.opened || this.closing || this.local.closing) return this.lost
    if (this._written === -1) this._written = await writtenOf(this.local)
    const recorded = await recordedLength(this)
    if (recorded > this._written && recorded > this.local.length) {
      this._written = recorded
      await this.local.setUserData(WRITTEN, c.encode(c.uint, recorded)).catch(noop)
    }
    const lost = Math.max(0, Math.max(recorded, this._written) - this.local.length)
    if (lost > 0) this.held = true
    if (lost !== this.lost) {
      this.lost = lost
      this.emit('lost', lost)
    }
    if (lost > 0) this._askBack()
    return lost
  }

  _askBack() {
    if (this._askedBack) return
    this._askedBack = true
    const start = this.local.length
    try {
      this.local.on('append', () => this._afterUpdate())
      this.local
        .download({ start, end: start + this.lost })
        .done()
        .catch(noop)
    } catch {}
  }

  async append(value, opts) {
    if (this.opened === false) await this.ready()
    await this.checkLost()
    if (this.held || this.local.closing) throw new Error(this.lostMessage)
    return super.append(value, opts)
  }
}

function noop() {}

module.exports = { Base, recordedLength, writtenOf, fetchLost, WRITTEN }
