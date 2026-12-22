const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const tombstone = require('@ciranda/tombstone')
const { isTimeZone } = require('./schedule')
const ics = require('./ics')

const FILE = 'calendars.json'
const VERSION = 1
const MAX_CALENDARS = 10
const MAX_FILE = 8 * 1024 * 1024
const MAX_NAME = 100
const LABEL = 'capy/calendars'
const ANSWERS = ['no', 'if-needed', 'yes']
const UNREADABLE = 'Capy couldn’t read this file. Choose an .ics file on this device.'

class Calendars {
  constructor(dir, { sealer = null, now = Date.now } = {}) {
    this.sealer = sealer
    this.now = now
    this.file = path.join(dir, FILE)
    this.calendars = null
    this.locked = false
    this.secret = null
    this.key = null
    this._loading = null
    this._saver = new tombstone.WholeFile(this.file, () => this._text())
  }

  async list() {
    await this._load()
    return { locked: this.locked, calendars: this.calendars.map(viewOf) }
  }

  // A locked file (its key didn't open) is started again by an import, as the window says
  async add(file, tz) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
      throw new Error('file must be a path on this device')
    }
    if (!isTimeZone(tz)) throw new Error('tz must be a time zone')
    await this._load()
    const stat = await fs.promises.stat(file).catch(() => null)
    if (!stat?.isFile()) throw new Error(UNREADABLE)
    if (stat.size > MAX_FILE) {
      throw new Error('This calendar file is too big. The most Capy reads is 8 MB')
    }
    const text = await fs.promises.readFile(file, 'utf8').catch(() => null)
    if (text === null) throw new Error(UNREADABLE)
    const parsed = ics.parse(text, tz)
    const name = (parsed.name || path.basename(file).replace(/\.ics$/i, '')).slice(0, MAX_NAME)
    await this._seal()
    // a calendar of the same name is that calendar exported again: the new copy replaces it
    const others = this.calendars.filter((calendar) => calendar.name !== name)
    if (others.length >= MAX_CALENDARS) {
      throw new Error('Capy keeps up to 10 calendars. Remove one before you import another')
    }
    const id = b4a.toString(crypto.randomBytes(8), 'hex')
    const { zones, events, partial } = parsed
    const calendar = { id, name, at: this.now(), zones, events, partial }
    const replaced = others.length < this.calendars.length
    await this._change([...others, calendar])
    this.locked = false
    return { ...viewOf(calendar), replaced }
  }

  async remove(id) {
    await this._load()
    const kept = this.calendars.filter((calendar) => calendar.id !== id)
    if (kept.length === this.calendars.length) return false
    await this._change(kept)
    return true
  }

  async answers(times) {
    await this._load()
    if (this.locked) {
      throw new Error('Capy couldn’t open your calendars on this device. Import them again')
    }
    if (this.calendars.length === 0) throw new Error('Import a calendar first')
    return times.map(([start, end]) => ANSWERS[ics.levelOf(this.calendars, start, end)])
  }

  async busyAt(time) {
    if (this.locked) return false
    await this._load()
    // an all-day event is a day off or a trip, not a meeting
    const timed = this.calendars.map((calendar) => ({
      ...calendar,
      events: calendar.events.filter((event) => !event.day)
    }))
    return !this.locked && ics.levelOf(timed, time, time + 1) === ics.BUSY
  }

  async _change(calendars) {
    const before = this.calendars
    this.calendars = calendars
    try {
      await this._saver.save()
    } catch (err) {
      this.calendars = before
      throw err
    }
  }

  _load() {
    if (this.locked) this._loading = null
    this._loading ??= this._read().catch((err) => {
      this._loading = null
      throw err
    })
    return this._loading
  }

  async _read() {
    this.calendars = []
    this.locked = false
    const text = await fs.promises.readFile(this.file, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (text === null) return
    const saved = jsonOf(text)
    if (saved?.v === VERSION && Array.isArray(saved.calendars)) {
      this.calendars = saved.calendars
      return
    }
    const opened = this.sealer && saved ? await this.sealer.tryOpen(saved.key) : null
    const secret =
      opened?.ok && /^[0-9a-f]{64}$/.test(opened.text) ? b4a.from(opened.text, 'hex') : null
    const box = secret && tombstone.open(b4a.from(String(saved.box), 'base64'), keyOf(secret))
    const calendars = box && jsonOf(b4a.toString(box))
    if (!Array.isArray(calendars)) {
      console.error('the calendars did not open on this device:', opened?.reason || 'not ours')
      this.locked = true
      return
    }
    this.calendars = calendars
    this.secret = secret
    this.key = saved.key
  }

  // the sealer takes small texts only, so it seals a random secret whose key seals the calendars
  async _seal() {
    if (this.secret || !this.sealer) return
    const secret = tombstone.secret()
    const answer = await this.sealer.trySeal(b4a.toString(secret, 'hex'))
    if (answer.ok) {
      this.secret = secret
      this.key = answer.sealed
    } else if (answer.reason !== 'unavailable') {
      throw new Error(
        'Capy couldn’t seal your calendar on this device. Nothing was saved: try again.'
      )
    }
  }

  _text() {
    if (!this.secret) return JSON.stringify({ v: VERSION, calendars: this.calendars })
    const box = tombstone.seal(b4a.from(JSON.stringify(this.calendars)), keyOf(this.secret))
    return JSON.stringify({ v: VERSION, key: this.key, box: b4a.toString(box, 'base64') })
  }
}

function keyOf(secret) {
  return tombstone.keyOf(secret, LABEL)
}

function jsonOf(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function viewOf({ id, name, at, events, partial }) {
  return { id, name, at, events: events.length, partial }
}

module.exports = { Calendars, MAX_CALENDARS, MAX_FILE }
