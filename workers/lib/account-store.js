const Autobase = require('autobase')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')

const TIMED_STATUSES = ['away', 'busy', 'invisible']
const LEAVE_WAIT = 5000
// a wait still pending after this likely waits for blocks no peer sends: a room shows as stalled, and callers stop waiting
const OPEN_FOR = 5000

async function localOf(store) {
  const local = Autobase.getLocalCore(store)
  await local.ready()
  const { length } = local
  const { referrer } = await Autobase.getUserData(local)
  await local.close()
  await store.close()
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

function removeDir(dir) {
  return fs.promises.rm(dir, { recursive: true, force: true })
}

function deviceOnly(room) {
  return room.secure === true || room.info?.secure === true || room.info?.ephemeral === true
}

function randomId() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

function noop() {}

// whether a wait ends within a stall: one for blocks no peer sends ends only with its room's close
async function settles(promise) {
  let timer = null
  const stalls = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), OPEN_FOR)
    timer.unref()
  })
  const settled = await Promise.race([Promise.allSettled([promise]).then(() => true), stalls])
  clearTimeout(timer)
  return settled
}

module.exports = {
  localOf,
  localKeyOf,
  deviceOnly,
  randomId,
  removeDir,
  noop,
  LEAVE_WAIT,
  OPEN_FOR,
  settles,
  TIMED_STATUSES
}
