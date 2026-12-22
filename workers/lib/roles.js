const b4a = require('b4a')
const { ROLES, record, replaces } = require('./checks')
const { signable } = require('./identity')
const { signedIn } = require('./lineage')

const may = {
  delete: (role) => role === 'owner' || role === 'admin' || role === 'moderator',
  correct: (role) => role === 'owner' || role === 'admin' || role === 'moderator',
  run: (role) => role === 'owner' || role === 'admin',
  rename: (role) => role === 'owner' || role === 'admin',
  picture: (role) => role === 'owner' || role === 'admin',
  board: (role) => role === 'owner' || role === 'admin',
  admit: (role) => role === 'owner' || role === 'admin',
  ruleRecording: (role) => role === 'owner' || role === 'admin'
}

function mayRecord(who, role) {
  if (who === 'owner') return role === 'owner'
  if (who === 'admins') return role === 'owner' || role === 'admin'
  return who === 'everyone'
}

async function roleIn(view, key) {
  const role = await recordedRole(view, key)
  if (role === 'owner' || role === 'member') return role
  const ban = await view.get('@capy/bans', { target: key })
  return ban && ban.banned ? 'member' : role
}

async function recordedRole(view, key) {
  const owner = await view.findOne('@capy/owners', {})
  if (owner && b4a.equals(owner.key, key)) return 'owner'
  if (await view.findOne('@capy/room-settings', {})) return 'member'
  const named = await view.get('@capy/roles', { target: key })
  return named ? named.role : 'member'
}

function grants(signer, from, to) {
  if (signer === 'owner') return true
  if (signer !== 'admin') return false
  return from !== 'admin' && to !== 'admin'
}

async function applyRole(data, context, roomKey) {
  if (!record.role(data)) return
  if (!(await signedIn(context.view, data.proof, signable.role(roomKey, data), data.key))) return
  const view = context.view
  if (await view.findOne('@capy/room-settings', {})) return
  const owner = await view.findOne('@capy/owners', {})
  if (!owner || b4a.equals(owner.key, data.target)) return
  const current = await view.get('@capy/roles', { target: data.target })
  const signer = await roleIn(view, data.key)
  if (!grants(signer, current ? current.role : 'member', data.role)) return
  if (!replaces(current, data)) return
  await view.insert('@capy/roles', data)
}

async function maysBan(view, key, target) {
  const signer = await roleIn(view, key)
  if (signer === 'owner') return true
  if (signer !== 'admin') return false
  return !may.run(await recordedRole(view, target))
}

function grantable(mine, theirs) {
  if (theirs === 'owner') return []
  return ROLES.filter((role) => role !== theirs && grants(mine, theirs, role))
}

function runs(mine, theirs) {
  if (mine === 'owner') return theirs !== 'owner'
  return mine === 'admin' && !may.run(theirs)
}

module.exports = { ROLES, may, mayRecord, roleIn, grants, applyRole, maysBan, grantable, runs }
