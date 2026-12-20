const logged = require('./logged')

const SUSPEND_WAIT = 5000

class Lifecycle {
  constructor({ session, swarm, store, lan, nearby, idle, resumed, wait = SUSPEND_WAIT }) {
    this.session = session
    this.swarm = swarm
    this.store = store
    this.lan = lan
    this.nearby = nearby
    this.idle = idle
    this.resumed = resumed
    this.wait = wait
    this.suspended = false
    this._swarmSuspended = Promise.resolve()
    this._steps = Promise.resolve()
  }

  suspend() {
    if (this.suspended) return null
    this.suspended = true
    return this._then(async () => {
      await this.session.suspend().catch(logged('session suspend'))
      this._swarmSuspended = this.swarm.suspend().catch(logged('swarm suspend'))
      const extension = this.session.suspendSwarms().catch(logged('extension suspend'))
      await this._upTo(Promise.all([this._swarmSuspended, extension]), 'suspend')
      await this.lan?.suspend().catch(this.nearby)
      await this.store.suspend().catch(logged('store suspend'))
      if (this.suspended) this.idle()
    })
  }

  resume() {
    if (!this.suspended) return null
    this.suspended = false
    return this._then(async () => {
      await this._swarmSuspended
      await this.store.resume().catch(logged('store resume'))
      await this.lan?.resume().catch(this.nearby)
      await this.swarm.resume().catch(logged('swarm resume'))
      // the extension looks for peers again on resume, which a swarm still suspended would lose
      const extension = this.session.resumeSwarms().catch(logged('extension resume'))
      const moved = await this.session.resume().catch(logged('session resume'))
      await this._upTo(extension, 'extension resume')
      this.resumed(moved === true)
    })
  }

  async _upTo(promise, label) {
    let timer = null
    const wait = new Promise((resolve) => {
      timer = setTimeout(() => resolve(true), this.wait)
    })
    const late = await Promise.race([promise.then(() => false), wait])
    clearTimeout(timer)
    if (late) console.error(label + ': still running after ' + this.wait + ' ms, going on')
  }

  _then(step) {
    this._steps = this._steps.then(step).catch(logged('lifecycle'))
    return this._steps
  }
}

module.exports = { Lifecycle, SUSPEND_WAIT }
