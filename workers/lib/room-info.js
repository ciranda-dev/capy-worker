const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { record, replaces, nextAt } = require('./checks')
const { REASONS } = require('./secure')
const { may, roleIn } = require('./roles')
const { shownName } = require('./limits')
const { lineId, noteLine, isSecure } = require('./room-view')

module.exports = class RoomInfo {
  constructor(room) {
    this.room = room
  }

  _addInfoRoutes() {
    // Only records a member's request; whether to obey it is the account's call
    this.room.router.add('@capy/erase-room', async (data, context) => {
      if (
        !REASONS.includes(data.reason) ||
        !(await this.room.messages._signedBy(context.view, data, signable.erase))
      ) {
        return
      }
      if (!(await isSecure(context.view))) return
      const members = await context.view.find('@capy/members', {}).toArray()
      if (!members.some((member) => b4a.equals(member.key, data.key))) return
      if (await context.view.get('@capy/erasures', { key: data.key })) return
      await context.view.insert('@capy/erasures', data)
    })
    // Only apply writes the history line; add-message skips a message that says `renamed`
    this.room.router.add('@capy/rename-room', async (data, context) => {
      if (
        !record.rename(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.rename))
      ) {
        return
      }
      const created = await context.view.findOne('@capy/rooms', {})
      if (!created || !may.rename(await roleIn(context.view, data.key))) return
      const current = await renameIn(context.view)
      if (!replaces(current, data)) return
      if (data.name === (current ? current.name : created.name)) return
      await context.view.insert('@capy/renames', data)
      await noteRenamed(context.view, data, context.from)
    })
    // The room keeps only the newest picture, since one is up to 32 KB
    this.room.router.add('@capy/set-room-photo', async (data, context) => {
      if (
        !record.roomPhoto(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.roomPhoto))
      ) {
        return
      }
      if (!(await context.view.findOne('@capy/rooms', {}))) return
      if (!may.picture(await roleIn(context.view, data.key))) return
      const current = await photoIn(context.view)
      if (!replaces(current, data)) return
      if (samePhoto(current ? current.photo : null, data.photo)) return
      if (current) await context.view.delete('@capy/room-photos', { at: current.at })
      await context.view.insert('@capy/room-photos', data)
      await notePictured(context.view, data, context.from)
    })
    this.room.router.add('@capy/set-ask-to-join', async (data, context) => {
      if (
        !record.askToJoin(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.askToJoin))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (!may.admit(await roleIn(context.view, data.key))) return
      const current = await askToJoinIn(context.view)
      if (!replaces(current, data)) return
      if (data.on === (current ? current.on : false)) return
      if (current) await context.view.delete('@capy/asks-to-join', { at: current.at })
      await context.view.insert('@capy/asks-to-join', data)
      await noteAsking(context.view, data, context.from)
    })
    this.room.router.add('@capy/set-recording-rule', async (data, context) => {
      if (
        !record.recordingRule(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.recordingRule))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (!may.ruleRecording(await roleIn(context.view, data.key))) return
      const current = await recordingRuleIn(context.view)
      if (!replaces(current, data)) return
      if (data.who === (current ? current.who : 'everyone')) return
      if (current) await context.view.delete('@capy/recording-rules', { at: current.at })
      await context.view.insert('@capy/recording-rules', data)
      await noteRecordingRule(context.view, data, context.from)
    })
  }

  // Null until the room record replicates to a joiner
  async getRoomInfo() {
    const created = await this.room.base.view.findOne('@capy/rooms', {})
    if (!created) return created
    const renamed = await renameIn(this.room.base.view)
    // Without the invisible characters that can turn a name around
    return { ...created, name: shownName(renamed ? renamed.name : created.name) }
  }

  async rename(name) {
    const current = await renameIn(this.room.base.view)
    const record = this.room.meetings._sign({ name, at: nextAt(current) }, 'rename')
    await this.room._append(Dispatch.encode('@capy/rename-room', record))
    await this.room.base.update()
  }

  async mayRename() {
    if (!this.room.identity) return false
    return may.rename(await roleIn(this.room.base.view, this.room.identity.key))
  }

  async getPhoto() {
    const current = await photoIn(this.room.base.view)
    return current ? current.photo : null
  }

  async setPhoto(photo) {
    const current = await photoIn(this.room.base.view)
    const record = this.room.meetings._sign({ photo, at: nextAt(current) }, 'roomPhoto')
    await this.room._append(Dispatch.encode('@capy/set-room-photo', record))
    await this.room.base.update()
  }

  async getAskToJoin() {
    const current = await askToJoinIn(this.room.base.view)
    return current !== null && current.on
  }

  async setAskToJoin(on) {
    const current = await askToJoinIn(this.room.base.view)
    const record = this.room.meetings._sign({ on, at: nextAt(current) }, 'askToJoin')
    await this.room._append(Dispatch.encode('@capy/set-ask-to-join', record))
    await this.room.base.update()
  }

  async getRecordingRule() {
    const current = await recordingRuleIn(this.room.base.view)
    return current ? current.who : 'everyone'
  }

  async setRecordingRule(who) {
    const current = await recordingRuleIn(this.room.base.view)
    const record = this.room.meetings._sign({ who, at: nextAt(current) }, 'recordingRule')
    await this.room._append(Dispatch.encode('@capy/set-recording-rule', record))
    await this.room.base.update()
  }

  async mayAdmit() {
    if (!this.room.identity || this.room.secure) return false
    return may.admit(await roleIn(this.room.base.view, this.room.identity.key))
  }

  async mayPicture() {
    if (!this.room.identity) return false
    return may.picture(await roleIn(this.room.base.view, this.room.identity.key))
  }

  async addRoomInfo() {
    const id = b4a.toString(crypto.randomBytes(16), 'hex')
    this.room.invite = await this.room.getInvite()
    await this.room.base.append(
      Dispatch.encode('@capy/add-room', {
        id,
        name: this.room.name,
        invite: this.room.invite,
        info: this.room.info
      })
    )
  }

  // reason: 'owner', 'ended' or 'timer'
  async erase(reason) {
    const record = this.room.meetings._sign({ reason, at: Date.now() }, 'erase')
    await this.room.base.append(Dispatch.encode('@capy/erase-room', record))
  }

  async getErasures() {
    const records = await this.room.base.view.find('@capy/erasures', {}).toArray()
    return records.map((record) => {
      return { by: b4a.toString(record.key, 'hex'), reason: record.reason, at: record.at }
    })
  }
}

async function noteRenamed(view, { key, name, at, proof }, from) {
  const info = { at, from: b4a.toString(from, 'hex'), renamed: b4a.toString(key, 'hex'), name }
  await noteLine(view, lineId(at, proof), info)
}

async function notePictured(view, { key, photo, at, proof }, from) {
  const info = {
    at,
    from: b4a.toString(from, 'hex'),
    pictured: b4a.toString(key, 'hex'),
    removed: photo === null
  }
  await noteLine(view, lineId(at, proof), info)
}

async function noteAsking(view, { key, on, at, proof }, from) {
  const info = { at, from: b4a.toString(from, 'hex'), asking: b4a.toString(key, 'hex'), on }
  await noteLine(view, lineId(at, proof), info)
}

async function noteRecordingRule(view, { key, who, at, proof }, from) {
  const info = { at, from: b4a.toString(from, 'hex'), ruled: b4a.toString(key, 'hex'), who }
  await noteLine(view, lineId(at, proof), info)
}

// Renames are keyed by `at`, so the last one is the newest
async function renameIn(view) {
  const [newest] = await view.find('@capy/renames', {}, { reverse: true, limit: 1 }).toArray()
  return newest || null
}

async function photoIn(view) {
  return await view.findOne('@capy/room-photos', {})
}

async function askToJoinIn(view) {
  return await view.findOne('@capy/asks-to-join', {})
}

async function recordingRuleIn(view) {
  return await view.findOne('@capy/recording-rules', {})
}

function samePhoto(a, b) {
  return a === null || b === null ? a === b : b4a.equals(a, b)
}
