const b4a = require('b4a')
const { ROLES, record, replaces } = require('./checks')
const { signable } = require('./identity')
const { signedIn } = require('./lineage')

// Roles, after Keet's Administrator and Moderator: besides its owner (whoever created
// the room, the signed set-owner), an open room has admins and moderators. A moderator deletes
// anyone's message; an admin also keeps people out of the room (the ban, which removes their
// writers; from the member's card too), mutes them in its chat, ends the call
// for everyone and mutes, lowers the hand of or removes someone from a call, like the
// owner, for anyone but the owner and the other admins; and since 1.0.4 renames the room (since
// 1.0.8 also sets its picture, since 1.0.12 changes and unlocks a call's board someone else
// locked, since 1.0.20 turns Ask to join on or off and lets people into a call), like the owner.
// Only the owner names or removes admins; the owner and the admins name and remove moderators. Each
// change is a record signed by whoever makes it, checked here in apply on every peer: what the
// signer may do is what the room's view says at that place in the log, so a role taken back earlier
// in the log counts for nothing later on, and a member's modified app can't promote itself (nobody
// can name themselves: a record's signer and target differ). Someone the room keeps out has no role
// while they're out. A secure room has its owner and nobody else: no roles there

// What each role may do. 'member' is everyone else
const may = {
  // Delete anyone's message (the delete, besides its author)
  delete: (role) => role === 'owner' || role === 'admin' || role === 'moderator',
  // keep people out of the room, mute them in its chat, end the call for everyone, mute, lower
  // a hand, remove from a call
  run: (role) => role === 'owner' || role === 'admin',
  // Rename the room; in a secure room, whose only role is its owner (roleIn), its owner
  rename: (role) => role === 'owner' || role === 'admin',
  // Set, change or take off the room's picture, as a rename
  picture: (role) => role === 'owner' || role === 'admin',
  // Change a call's board someone else locked, and unlock it, besides whoever
  // locked it
  board: (role) => role === 'owner' || role === 'admin',
  // Turn Ask to join on or off for the room's calls, and let people into a call while
  // it's on (or not): the owner and the admins, who join its calls directly
  admit: (role) => role === 'owner' || role === 'admin',
  // Say who may record the room's calls
  ruleRecording: (role) => role === 'owner' || role === 'admin'
}

// Whether someone with this role may record a call under the room's rule
function mayRecord(who, role) {
  if (who === 'owner') return role === 'owner'
  if (who === 'admins') return role === 'owner' || role === 'admin'
  return who === 'everyone'
}

// The role of an identity (a buffer) as the room's view says: 'owner', 'admin', 'moderator' or
// 'member'. Someone kept out has none while they're out, and a secure room has only its owner
async function roleIn(view, key) {
  const role = await recordedRole(view, key)
  if (role === 'owner' || role === 'member') return role
  const ban = await view.get('@capy/bans', { target: key })
  return ban && ban.banned ? 'member' : role
}

// The role the room names an identity with, kept out or not
async function recordedRole(view, key) {
  const owner = await view.findOne('@capy/owners', {})
  if (owner && b4a.equals(owner.key, key)) return 'owner'
  if (await view.findOne('@capy/room-settings', {})) return 'member' // a secure room
  const named = await view.get('@capy/roles', { target: key })
  return named ? named.role : 'member'
}

// Whether someone with the role `signer` may change someone's role from `from` to `to`: the
// owner any, an admin only from and to moderator or none
function grants(signer, from, to) {
  if (signer === 'owner') return true
  if (signer !== 'admin') return false
  return from !== 'admin' && to !== 'admin'
}

// set-role's apply: signed by its `key` for this room, about someone who isn't the room's
// owner, by someone allowed to make that change there in the log, and newer than the change
// the room keeps (checks.replaces: a replay of an older one changes nothing)
async function applyRole(data, context, roomKey) {
  if (!record.role(data)) return
  // From no lineage the room keeps revoked (lineage.js)
  if (!(await signedIn(context.view, data.proof, signable.role(roomKey, data), data.key))) return
  const view = context.view
  if (await view.findOne('@capy/room-settings', {})) return // a secure room has no roles
  const owner = await view.findOne('@capy/owners', {})
  if (!owner || b4a.equals(owner.key, data.target)) return
  const current = await view.get('@capy/roles', { target: data.target })
  const signer = await roleIn(view, data.key)
  if (!grants(signer, current ? current.role : 'member', data.role)) return
  if (!replaces(current, data)) return
  await view.insert('@capy/roles', data)
}

// Whether an identity may keep someone out of the room or let them back, and mute them
// in its chat or unmute them: the owner anyone, an admin anyone but the owner and the
// other admins
async function maysBan(view, key, target) {
  const signer = await roleIn(view, key)
  if (signer === 'owner') return true
  if (signer !== 'admin') return false
  return !may.run(await recordedRole(view, target))
}

// The roles someone with the role `mine` may give someone whose role is `theirs`, besides the
// one they have: what the view offers ('member' takes a role back)
function grantable(mine, theirs) {
  if (theirs === 'owner') return []
  return ROLES.filter((role) => role !== theirs && grants(mine, theirs, role))
}

// Whether someone with the role `mine` runs a call over someone with the role `theirs`:
// the owner over everyone, an admin over everyone but the owner and the admins
function runs(mine, theirs) {
  if (mine === 'owner') return theirs !== 'owner'
  return mine === 'admin' && !may.run(theirs)
}

module.exports = { ROLES, may, mayRecord, roleIn, grants, applyRole, maysBan, grantable, runs }
