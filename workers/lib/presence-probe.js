// Presence's link quality and the test before a call, probe.js (presence.js holds it as
// this.prober)
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Link = require('./quality')
const { Budget } = require('./budget')
const probing = require('./probe')
const { shapeOf, scheduleOf, Tally, tallyOf, readingOf, BOUNDS } = probing
const LAYOUT_EVERY = probing.AUDIO_EVERY // ms: one audio frame's slot
const { PROBE_PEOPLE, ECHOING, ECHO_ASKS, ECHO_MAX } = require('./presence-limits')
const { encodeProbe, echoOf } = require('./presence-datagrams')

const PROBE_WAIT = 2000 // ms the answer to the test (yes or no, then its tally) is waited for
const PROBE_TAIL = { least: 300, most: 1500 } // ms for the last echoes: three round trips
const PROBE_TICK = 10 // ms between two looks at what is due to go
const ECHO_FOR = 2000 // ms past the test's own length that a test taken here lasts at most
const ECHO_RATE = { count: 1600, window: 1000 } // a 2.5 Mbit/s test is ~330 a second

module.exports = class PresenceProbe {
  constructor(presence) {
    this.presence = presence
  }

  _transportOf(channel) {
    const socket = channel.userData
    return {
      rtt: rttOf(socket),
      relayed: this.presence.relayed ? this.presence.relayed(socket) === true : false
    }
  }

  _readingOf(channel, now) {
    const socket = channel.userData
    const relayed = this.presence.relayed ? this.presence.relayed(socket) === true : false
    const link = this.presence._links.get(channel)
    if (!link) {
      // no voice heard yet (a muted mic): the delay alone says how it is, not Checking
      const rtt = rttOf(socket)
      return { level: Link.judge(rtt, null), rtt, lost: null, jitter: 0, frames: 0, relayed }
    }
    return link.read(now, rttOf(socket), relayed)
  }

  // one test at a time: one asked while another runs is that one
  probe(opts) {
    if (!this.presence._probing) {
      this.presence._probing = this._probe(opts).finally(() => {
        this.presence._probing = null
      })
    }
    return this.presence._probing
  }

  async _probe({ shape = null, people = PROBE_PEOPLE, wait = PROBE_WAIT } = {}) {
    const form = shapeOf(shape)
    const seen = new Set()
    const targets = []
    for (const channel of this.presence.channels) {
      const key = this.presence._who.get(channel)
      if (
        !key ||
        key === this.presence.identity?.hex ||
        !this.presence._tells(channel) ||
        seen.has(key)
      ) {
        continue
      }
      seen.add(key)
      if (targets.length < people) targets.push(channel)
    }
    const out = {
      online: seen.size,
      asked: targets.length,
      answered: 0,
      refused: 0,
      readings: [],
      links: targets.map((channel) => this._transportOf(channel))
    }
    if (targets.length === 0) return out
    const id = probeId()
    const said = await Promise.all(
      targets.map((channel) => this._ask(channel, { ask: id, ms: form.ms }, 'ok', wait))
    )
    out.refused = said.filter((answer) => answer === 'no').length
    const taking = targets.filter(
      (channel, i) => said[i] === 'ok' && this.presence.channels.has(channel)
    )
    out.answered = taking.length
    if (taking.length === 0 || this.presence.closing) return out
    const schedule = scheduleOf(form)
    const tags = [[], []]
    const random = crypto.randomBytes(8 * schedule.length)
    const items = schedule.map((item, i) => {
      const tag = random.subarray(i * 8, i * 8 + 8)
      tags[item.stream].push(tag)
      return { ...item, seq: tags[item.stream].length, tag }
    })
    for (const channel of taking) {
      this.presence._probes.set(channel, { id, tags, back: new Tally() })
    }
    try {
      const sent = await this._burst(id, items)
      const rtts = taking.map((channel) => rttOf(channel.userData) || 0)
      const tail = Math.min(PROBE_TAIL.most, Math.max(PROBE_TAIL.least, 3 * Math.max(...rtts)))
      if (!this.presence.closing) await new Promise((resolve) => setTimeout(resolve, tail))
      const kept = taking.filter((channel) => this.presence._probes.has(channel))
      const tallies = await Promise.all(
        kept.map((channel) => this._ask(channel, { done: id }, 'tally', wait))
      )
      out.readings = kept
        .filter((channel) => this.presence._probes.has(channel))
        .map((channel) => {
          const { rtt, relayed } = this._transportOf(channel)
          const tally = tallyOf(tallies[kept.indexOf(channel)])
          const { back } = this.presence._probes.get(channel)
          return readingOf({ shape: form, sent, tally, back, rtt, relayed })
        })
    } finally {
      for (const channel of taking) this.presence._probes.delete(channel)
    }
    return out
  }

  _burst(id, items) {
    return new Promise((resolve) => {
      const start = Date.now()
      const sent = { packets: [0, 0], bytes: 0, span: 0 }
      let next = 0
      let timer = null
      const end = () => {
        clearTimeout(timer)
        this.presence._burstStop = null
        sent.span = Date.now() - start + LAYOUT_EVERY
        resolve(sent)
      }
      const tick = () => {
        const now = Date.now()
        while (next < items.length && items[next].at <= now - start) {
          const item = items[next++]
          const datagram = encodeProbe(this.presence.topic, id, item, now)
          for (const [channel, run] of this.presence._probes) {
            if (run.id === id) channel.userData.trySend(datagram)
          }
          sent.packets[item.stream]++
          sent.bytes += item.size
        }
        if (next >= items.length || this.presence._probes.size === 0) end()
        else timer = setTimeout(tick, PROBE_TICK)
      }
      this.presence._burstStop = end
      tick()
    })
  }

  _ask(channel, message, expect, wait) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this._answer(channel, null), wait)
      this._answer(channel, null)
      this.presence._answers.set(channel, {
        id: message.ask || message.done,
        expect,
        resolve: (answer) => {
          clearTimeout(timer)
          resolve(answer)
        }
      })
      channel.messages[16].send(message)
    })
  }

  _answer(channel, answer) {
    const waiting = this.presence._answers.get(channel)
    if (!waiting) return
    this.presence._answers.delete(channel)
    waiting.resolve(answer)
  }

  _onprobe(message, channel) {
    if (!message || typeof message !== 'object') return
    if (isProbeId(message.ask)) return this._takeProbe(channel, message.ask, message.ms)
    if (isProbeId(message.done)) return this._endProbe(channel, message.done)
    const waiting = this.presence._answers.get(channel)
    if (!waiting) return
    if (waiting.expect === 'ok' && (message.ok === waiting.id || message.no === waiting.id)) {
      this._answer(channel, message.ok === waiting.id ? 'ok' : 'no')
    } else if (waiting.expect === 'tally' && message.tally === waiting.id) {
      this._answer(channel, message)
    }
  }

  _takeProbe(channel, id, ms) {
    const now = Date.now()
    const identity = this.presence.budgets._identityOf(channel)
    let yes =
      this.presence._shown &&
      this.presence._tells(channel) &&
      identity !== null &&
      !this.presence.blocked.has(identity) &&
      Number.isFinite(ms)
    if (yes) {
      let running = 0
      for (const [other, test] of this.presence._echoes) {
        if (other !== channel && test.until > now) running++
      }
      yes = running < ECHOING
    }
    if (yes) {
      const key = this.presence.budgets._spenderOf(identity)
      let asks = this.presence._echoAsks.get(key)
      if (!asks) this.presence._echoAsks.set(key, (asks = new Budget(ECHO_ASKS)))
      yes = asks.take(0, now)
    }
    if (!yes) {
      channel.messages[16].send({ no: id })
      return
    }
    const length = Math.min(BOUNDS.ms[1], Math.max(0, ms))
    this.presence._echoes.set(channel, {
      id,
      until: now + length + ECHO_FOR,
      tally: new Tally(),
      rate: new Budget(ECHO_RATE),
      left: ECHO_MAX
    })
    channel.messages[16].send({ ok: id })
  }

  _endProbe(channel, id) {
    const test = this.presence._echoes.get(channel)
    if (!test || test.id !== id) return
    this.presence._echoes.delete(channel)
    channel.messages[16].send({ tally: id, ...test.tally.read() })
  }

  _onprobedatagram(socket, read, datagram) {
    const channel = this.presence._bySocket.get(socket)
    const test = channel ? this.presence._echoes.get(channel) : null
    if (!test || test.id !== read.id) return
    const now = Date.now()
    if (now > test.until || test.left <= 0 || !test.rate.take(0, now)) return
    if (!test.tally.take(read.stream, read.seq, now, read.at, read.size)) return
    test.left--
    test.tally.echo(read.stream, read.size)
    channel.userData.trySend(echoOf(datagram, now))
  }

  // only a real echo carries back the random bytes its datagram went with
  _onecho(socket, read) {
    const channel = this.presence._bySocket.get(socket)
    const run = channel ? this.presence._probes.get(channel) : null
    if (!run || run.id !== read.id) return
    const tag = run.tags[read.stream]?.[read.seq - 1]
    if (!tag || !b4a.equals(tag, read.check)) return
    run.back.take(read.stream, read.seq, Date.now(), read.clock, read.size)
  }
}

// udx's smoothed round-trip time in ms, or null when the connection has none to say
function rttOf(socket) {
  const stream = socket && socket.rawStream
  const rtt = stream && stream.rtt
  if (!Number.isFinite(rtt) || rtt <= 0) return null
  return Math.round(rtt)
}

function isProbeId(value) {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff
}

function probeId() {
  const bytes = crypto.randomBytes(4)
  return (new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) % 0xffffffff) + 1
}
