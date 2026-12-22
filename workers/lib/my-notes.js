const fs = require('fs')
const path = require('path')
const { TEXT, COUNT, fits } = require('./limits')
const { isCallId, isElementId, isMs } = require('./rules-ids')
const { isClipId } = require('./rules-media')

const ROOM_ID = /^[0-9a-f]{32}$/
const KEY = /^[\w-]{1,64}$/
const MAX_POINTS = 5

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function linesOf(lines) {
  if (!Array.isArray(lines) || lines.length > COUNT.noteBlocks) {
    throw new Error(`notes are up to ${COUNT.noteBlocks} lines`)
  }
  const out = lines.map((line) => {
    if (!isObject(line) || !isElementId(line.id)) throw new Error('a line needs an id')
    if (!fits(line.text, TEXT.noteBlock)) {
      throw new Error(`a line is one line of up to ${TEXT.noteBlock.max} characters`)
    }
    if (!isMs(line.ms)) throw new Error('a line needs its moment of the call')
    return { id: line.id, text: line.text, ms: line.ms }
  })
  if (new Set(out.map((line) => line.id)).size !== out.length) {
    throw new Error('each line has an id of its own')
  }
  return out
}

function expandedOf(expanded) {
  if (!isObject(expanded)) throw new Error('expanded must be an object')
  const { model, key, notes } = expanded
  if (!model || !fits(model, TEXT.model)) throw new Error('expanded needs its model')
  if (typeof key !== 'string' || !KEY.test(key)) throw new Error('expanded needs its key')
  if (!Array.isArray(notes) || notes.length > COUNT.noteBlocks) {
    throw new Error(`expanded holds up to ${COUNT.noteBlocks} lines`)
  }
  const out = notes.map((note) => {
    if (!isObject(note) || !isElementId(note.id)) throw new Error('a line needs an id')
    if (!Array.isArray(note.points) || note.points.length > MAX_POINTS) {
      throw new Error(`a line has up to ${MAX_POINTS} points`)
    }
    return {
      id: note.id,
      points: note.points.map((point) => {
        if (!isObject(point) || !fits(point.text, TEXT.noteBlock) || !isMs(point.ms)) {
          throw new Error('a point is one line and the moment it comes from')
        }
        return { text: point.text, ms: point.ms }
      })
    }
  })
  if (new Set(out.map((note) => note.id)).size !== out.length) {
    throw new Error('each line is expanded once')
  }
  return { model, key, notes: out }
}

function keptOf(saved) {
  const kept = { lines: [], expanded: null }
  if (!isObject(saved)) return kept
  try {
    kept.lines = linesOf(saved.lines)
  } catch {}
  try {
    if (saved.expanded !== null) kept.expanded = expandedOf(saved.expanded)
  } catch {}
  return kept
}

function voiceOf(saved) {
  const texts = {}
  if (!isObject(saved)) return texts
  for (const [id, text] of Object.entries(saved)) {
    if (isClipId(id) && fits(text, TEXT.voiceText)) texts[id] = text
  }
  return texts
}

class MyNotes {
  constructor(dir) {
    this.dir = dir
    this._writing = new Map()
    this.closed = false
  }

  async get(roomId, callId) {
    const file = this._file(roomId, callId)
    await this._writing.get(file)?.catch(noop) // never what a save on its way replaces
    return keptOf(await read(file))
  }

  async setLines(roomId, callId, lines) {
    const clean = linesOf(lines)
    return await this._change(this._file(roomId, callId), (kept) => ({ ...kept, lines: clean }))
  }

  async setExpanded(roomId, callId, expanded) {
    const clean = expandedOf(expanded)
    return await this._change(this._file(roomId, callId), (kept) => ({ ...kept, expanded: clean }))
  }

  async getVoiceTexts(roomId) {
    const file = this._voiceFile(roomId)
    await this._writing.get(file)?.catch(noop)
    return voiceOf(await read(file))
  }

  async setVoiceText(roomId, clipId, text) {
    if (!isClipId(clipId)) throw new Error('clipId must be a voice message id')
    if (!fits(text, TEXT.voiceText)) {
      throw new Error(`a transcript is up to ${TEXT.voiceText.max} characters`)
    }
    return await this._change(
      this._voiceFile(roomId),
      (texts) => ({ ...texts, [clipId]: text }),
      voiceOf
    )
  }

  async dropVoiceTexts(roomId, ids) {
    const gone = new Set(ids)
    return await this._change(
      this._voiceFile(roomId),
      (texts) =>
        Object.keys(texts).some((id) => gone.has(id))
          ? Object.fromEntries(Object.entries(texts).filter(([id]) => !gone.has(id)))
          : null,
      voiceOf
    )
  }

  async purgeRoom(roomId) {
    if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) return
    const dir = this._roomDir(roomId)
    for (const [file, writing] of this._writing) {
      if (path.dirname(file) === dir) await writing.catch(noop)
    }
    await fs.promises.rm(dir, { recursive: true, force: true })
  }

  async close() {
    this.closed = true
    await Promise.all([...this._writing.values()].map((writing) => writing.catch(noop)))
  }

  _roomDir(roomId) {
    if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) throw new Error('not a room id')
    return path.join(this.dir, roomId)
  }

  _file(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    return path.join(this._roomDir(roomId), callId + '.json')
  }

  _voiceFile(roomId) {
    return path.join(this._roomDir(roomId), 'voice.json')
  }

  _change(file, fn, of = keptOf) {
    if (this.closed) return Promise.reject(new Error('Your notes are closed'))
    const before = this._writing.get(file) || Promise.resolve()
    const next = before.catch(noop).then(async () => {
      const kept = fn(of(await read(file)))
      if (kept === null) return null
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.writeFile(file + '.tmp', JSON.stringify(kept), { mode: 0o600 })
      await fs.promises.rename(file + '.tmp', file)
      return kept
    })
    this._writing.set(file, next)
    next.catch(noop).then(() => {
      if (this._writing.get(file) === next) this._writing.delete(file)
    })
    return next
  }
}

async function read(file) {
  let text
  try {
    text = await fs.promises.readFile(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function noop() {}

module.exports = { MyNotes, MAX_POINTS, linesOf, expandedOf, keptOf }
