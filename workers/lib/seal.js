// A secure room's file sealed with the system's keychain. Bare can't reach it, Electron
// can: its safeStorage (the Keychain on a Mac, DPAPI on Windows, the secret service on Linux)
// seals and opens a string in the main process. The worker asks over the pipe, a request and
// its answer matched by ref:
//   worker → main  { type: 'seal', ref, op: 'seal', text }      (text: what to seal)
//                  { type: 'seal', ref, op: 'open', sealed }    (sealed: base64)
//   main → worker  { type: 'sealed', ref, ok: true, sealed }    (or text, for an open)
//                  { type: 'sealed', ref, ok: false, reason }    ('unavailable' or 'failed')
// The Pear docs don't cover it (Electron's API). Main answers at once, and a main that doesn't
// answer in time counts as no sealing here: nothing waits for it longer than that

const TIMEOUT = 15000 // ms, long enough for a keychain that asks the person first
const MAX_TEXT = 16 * 1024 // a room.json is well under 1 KB
const REASONS = new Set(['unavailable', 'failed', 'timeout', 'closed'])

class Sealer {
  constructor(send, { timeout = TIMEOUT } = {}) {
    this.send = send
    this.timeout = timeout
    this._next = 0
    this._waiting = new Map() // ref -> resolve
  }

  // Resolves with the text sealed (base64), or null when this computer can't seal it (no
  // keychain, Linux's 'basic_text', no answer in time)
  async seal(text) {
    const answer = await this.trySeal(text)
    return answer.ok ? answer.sealed : null
  }

  // Resolves with the text a seal holds, or null when it can't be opened here: the keychain
  // can't (reset, another user's), there's none, or main didn't answer
  async open(sealed) {
    const answer = await this.tryOpen(sealed)
    return answer.ok ? answer.text : null
  }

  // The same with why not, for what must never be written plain where a keychain exists (the 24
  // words): { ok: true, sealed } or { ok: false, reason }. 'unavailable' is the host's own word
  // that it has no keychain to seal with (no module on a phone, Linux's basic_text); 'failed',
  // 'timeout', 'closed' and 'invalid' mean there may be one and this time it didn't seal
  async trySeal(text) {
    if (typeof text !== 'string' || text.length > MAX_TEXT) return { ok: false, reason: 'invalid' }
    const answer = await this._ask({ op: 'seal', text })
    if (answer.ok && typeof answer.sealed === 'string') return { ok: true, sealed: answer.sealed }
    return { ok: false, reason: reasonOf(answer) }
  }

  // { ok: true, text } or { ok: false, reason }, as trySeal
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
        done({ ok: false, reason: 'closed' }) // the pipe is gone
      }
    })
  }

  // Main's answer ({ type: 'sealed' }); one nobody waits for is dropped
  answer(message) {
    const done = this._waiting.get(message?.ref)
    if (done) done(message)
  }

  // What still waits gets no seal (a quit)
  close() {
    for (const done of [...this._waiting.values()]) done({ ok: false, reason: 'closed' })
  }
}

// Only the host says 'unavailable'; an answer with no seal in it, or a reason it doesn't know, failed
function reasonOf(answer) {
  return answer.ok !== true && REASONS.has(answer.reason) ? answer.reason : 'failed'
}

module.exports = { Sealer, TIMEOUT }
