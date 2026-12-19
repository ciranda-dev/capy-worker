const b4a = require('b4a')

// A response as bare-fetch gives one: status, headers, and a body read in chunks. The body is
// bare-stream's: a reader locks it, releaseLock lets it go, and cancelling the body while it is
// locked rejects ("Stream is locked", the crash); state.lockedCancels counts those.
// hang: a read waits until the reader is cancelled
function response({ status = 200, headers = {}, chunks = [], fail = null, hang = false } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const state = { cancelled: false, read: 0, locked: false, lockedCancels: 0, released: 0 }
  let wake = null
  const reader = {
    async read() {
      if (hang && !state.cancelled) return new Promise((resolve) => (wake = resolve))
      if (fail && state.read === fail.after) throw new Error(fail.message)
      if (state.cancelled || state.read >= chunks.length) return { done: true, value: undefined }
      return { done: false, value: b4a.from(chunks[state.read++]) }
    },
    async cancel() {
      state.cancelled = true
      if (wake) wake({ done: true, value: undefined })
      if (fail?.cancel) throw new Error('cancel failed')
    },
    releaseLock() {
      state.locked = false
      state.released++
      if (fail?.release) throw new Error('release failed')
    }
  }
  const body = {
    getReader() {
      if (state.locked) throw new TypeError('Stream is locked')
      state.locked = true
      return reader
    },
    async cancel() {
      if (state.locked) {
        state.lockedCancels++
        throw new TypeError('Stream is locked')
      }
      return reader.cancel()
    }
  }
  return {
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    body: chunks === null ? null : body,
    state
  }
}

// A fetch over a table { href: response options | (opts) => response options }, keeping each
// call's URL and options. Like bare-fetch, each request listens on its signal for as long as the
// signal lives and, on an abort, cancels its response's body (index.js's abort), whatever the
// body is doing then
function network(pages) {
  const calls = []
  const responses = []
  const fetch = async (href, opts) => {
    calls.push({ href, opts })
    if (opts.signal?.aborted) throw opts.signal.reason
    let res = null
    opts.signal.addEventListener('abort', () => {
      if (res?.body) res.body.cancel().catch(() => {}) // bare-fetch leaves this one unhandled
    })
    let page = pages[href]
    if (typeof page === 'function') page = page(opts)
    if (page === undefined) throw new Error('no such page: ' + href)
    if (page instanceof Error) throw page
    if (page.wait) {
      await new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason))
      })
    }
    res = response(page)
    responses.push(res)
    return res
  }
  return { fetch, calls, responses }
}

// AbortController for both runtimes (Bare has none built in): what fetchPreview uses of it
class Controller {
  constructor() {
    const listeners = []
    this.signal = {
      aborted: false,
      reason: undefined,
      addEventListener: (name, fn) => listeners.push(fn)
    }
    this._listeners = listeners
  }

  abort(reason) {
    this.signal.aborted = true
    this.signal.reason = reason
    for (const fn of this._listeners) fn()
  }
}

const agents = { 'http:': 'http-agent', 'https:': 'https-agent' }

const html = (body, type = 'text/html; charset=utf-8') => ({
  headers: { 'content-type': type },
  chunks: [body]
})

const deps = (net, more = {}) => ({
  fetch: net.fetch,
  agents,
  AbortController: Controller,
  ...more
})

module.exports = { network, Controller, html, deps }
