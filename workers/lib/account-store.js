const Autobase = require('autobase')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')

const TIMED_STATUSES = ['away', 'busy', 'invisible']
const LEAVE_WAIT = 5000 // ms a leave waits for the members online to get its record

// What this device has of the base in `store`: how much it wrote there, and the base's key
// once a device let it in (or a room's member answered it)
async function localOf(store) {
  const local = Autobase.getLocalCore(store)
  await local.ready()
  const { length } = local
  const { referrer } = await Autobase.getUserData(local)
  await local.close()
  await store.close() // a session made for this
  return { length, referrer }
}

async function localKeyOf(store) {
  const local = Autobase.getLocalCore(store)
  await local.ready()
  const key = local.key
  await local.close()
  await store.close()
  return key
}

// A secure room's directory with nothing that opens it: removed
function removeDir(dir) {
  return fs.promises.rm(dir, { recursive: true, force: true })
}

// A secure room (capacity-limited, erased when its call ends) stays on the device it's on: its
// list entry says `secure` (or info.secure, or info.ephemeral)
function deviceOnly(room) {
  return room.secure === true || room.info?.secure === true || room.info?.ephemeral === true
}

function randomId() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

function noop() {}

module.exports = {
  localOf,
  localKeyOf,
  deviceOnly,
  randomId,
  removeDir,
  noop,
  LEAVE_WAIT,
  TIMED_STATUSES
}
