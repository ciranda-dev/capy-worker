const TIMEOUT = 15000 // long enough for a keychain that asks the person first
const MAX_TEXT = 16 * 1024
const REASONS = new Set(['unavailable', 'failed', 'timeout', 'closed'])

class Sealer {
  constructor(send, { timeout = TIMEOUT } = {}) {
    this.send = send
    this.timeout = timeout
    this._next = 0
    this._waiting = new Map()
  }

  async seal(text) {
    const answer = await this.trySeal(text)
    return answer.ok ? answer.sealed : null
  }

  async open(sealed) {
    const answer = await this.tryOpen(sealed)
    return answer.ok ? answer.text : null
  }

  async trySeal(text) {
    if (typeof text !== 'string' || text.length > MAX_TEXT) return { ok: false, reason: 'invalid' }
    const answer = await this._ask({ op: 'seal', text })
    if (answer.ok && typeof answer.sealed === 'string') return { ok: true, sealed: answer.sealed }
    return { ok: false, reason: reasonOf(answer) }
  }

  async tryOpen(sealed) {
    if (typeof sealed !== 'string' || sealed.length > MAX_TEXT) {
      return { ok: false, reason: 'invalid' }
    }
    const answer = await this._ask({ op: 'open', sealed })
    if (answer.ok && typeof answer.text === 'string') return { ok: true, text: answer.text }
    return { ok: false, reason: reasonOf(answer) }
  }

  _ask(request) {
    const ref = ++this._next
    return new Promise((resolve) => {
      const timer = setTimeout(() => done({ ok: false, reason: 'timeout' }), this.timeout)
      const done = (answer) => {
        clearTimeout(timer)
        this._waiting.delete(ref)
        resolve(answer)
      }
      this._waiting.set(ref, done)
      try {
        this.send({ type: 'seal', ref, ...request })
      } catch {
        done({ ok: false, reason: 'closed' })
      }
    })
  }

  answer(message) {
    const done = this._waiting.get(message?.ref)
    if (done) done(message)
  }

  close() {
    for (const done of [...this._waiting.values()]) done({ ok: false, reason: 'closed' })
  }
}

function reasonOf(answer) {
  return answer.ok !== true && REASONS.has(answer.reason) ? answer.reason : 'failed'
}

module.exports = { Sealer, TIMEOUT }
