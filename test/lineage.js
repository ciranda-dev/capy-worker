// A device without the words and its lineage: keet-identity-key's documented calls
// only (bootstrap, attestData, verify with its receipts), the revocation a removal writes and
// what every base's apply then refuses, what each device is, a PIN reset and its approval,
// and the device file a linked device keeps
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const {
  Identity,
  generateWords,
  identityOf,
  bootstrapFor,
  verifyDevice,
  sameLineage,
  verify,
  signable
} = require('../workers/lib/identity')
const {
  MAX_REVOKED,
  revokedOf,
  signerIn,
  signedIn,
  revokedIn,
  isLineageOf,
  revocationOf
} = require('../workers/lib/lineage')
const { DeviceFile, savedOf } = require('../workers/lib/devicefile')
const { removalOf, applyRoomRemoval } = require('../workers/lib/devices')
const { record } = require('../workers/lib/checks')
const { createSwarms } = require('./helpers')

// A device linked from the words device `words0`, with a lineage of none of `avoid`'s
async function linked(words, words0, avoid = []) {
  const device = crypto.keyPair()
  const proof = await bootstrapFor(words, device.publicKey, [words0.lineage, ...avoid])
  return Identity.fromDevice({
    identity: words0.key,
    publicKey: device.publicKey,
    secretKey: device.secretKey,
    proof,
    pairingSecret: words0.pairingSecret
  })
}

async function openAccount(t, identity) {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  const account = new Account(store, swarm, { identity, origin: 'created' })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

test('should attest a device without the words, from the words, and refuse what isn’t one', async (t) => {
  const words = generateWords()
  const main = await Identity.from(words)
  t.ok(main.words, 'a words device')
  const phone = await linked(words, main)
  t.absent(phone.words, 'a linked device keeps no words')
  t.is(phone.hex, main.hex, 'the same identity')
  t.is(verify(phone.sign('hi'), 'hi'), main.hex, 'it signs as you, with its own key')
  const saved = phone.saved()
  t.ok(saved.secretKey.byteLength === 64 && saved.proof.equals(phone.lineage))
  t.ok(Identity.fromDevice(saved).lineage.equals(phone.lineage), 'it opens again from its file')
  t.exception(
    () => Identity.fromDevice({ ...saved, publicKey: crypto.randomBytes(32) }),
    /doesn’t open its account/
  )
  t.exception(() => Identity.fromDevice({ ...saved, secretKey: b4a.alloc(3) }), /No device key/)
  t.exception(() => Identity.fromDevice({ ...saved, pairingSecret: null }), /No pairing secret/)
  t.is(await identityOf(words), main.hex, 'the words name the identity, and keep nothing')
  await t.exception(identityOf(words.slice(1)), /Type all 24 words/)
  await t.exception(
    bootstrapFor(words, crypto.randomBytes(32), null, { tries: 0 }),
    /Could not make a key/
  )
  await t.exception(bootstrapFor(['no'], crypto.randomBytes(32)), /Type all 24 words/)
  t.is(verifyDevice('not a proof', main.key, phone.lineage), null)
  t.is(verifyDevice(phone.lineage, main.key, b4a.alloc(3)), null)
  t.is(verifyDevice(b4a.from('nonsense'), main.key, crypto.randomBytes(32)), null)
  // One lineage, and only one
  t.ok(sameLineage(phone.sign('x'), 'x', phone.lineage), 'what it signs is of its lineage')
  t.absent(sameLineage(main.sign('x'), 'x', phone.lineage), 'the words device’s run is not')
  t.absent(sameLineage(phone.sign('x'), 'y', phone.lineage), 'nor a proof over other data')
  t.absent(sameLineage(phone.sign('x'), null, phone.lineage), 'nor one over data, read as none')
  t.absent(sameLineage(phone.sign('x'), 'x', b4a.from('nonsense')), 'nor against nonsense')
  const broken = b4a.from(phone.lineage)
  broken[40] ^= 1 // it still decodes, and proves nothing
  t.absent(sameLineage(phone.sign('x'), 'x', broken), 'nor against a lineage that doesn’t hold')
  const later = await linked(words, main, [phone.lineage])
  t.absent(sameLineage(later.sign('x'), 'x', phone.lineage), 'another device, another lineage')
  t.is(
    verify(phone.sign('x'), 'x', [later.lineage]),
    main.hex,
    'another lineage revoked: still yours'
  )
  t.is(verify(phone.sign('x'), 'x', [phone.lineage]), null, 'its own revoked: nobody')
})

test('should revoke a lineage once, signed by its identity, and refuse it from then on', async (t) => {
  const words = generateWords()
  const main = await Identity.from(words)
  const other = await Identity.from(generateWords())
  const account = await openAccount(t, main)
  const view = account.view
  const phone = await linked(words, main)
  const device = crypto.randomBytes(32)
  const revocation = revocationOf(main, account.hex, { device, lineage: phone.lineage, at: 5 })
  t.ok(record.revocation(revocation))
  t.absent(isLineageOf(phone.sign('data'), main.key), 'a proof over data is no lineage')
  t.absent(isLineageOf(phone.lineage, other.key), 'nor one of another identity')
  t.absent(isLineageOf(b4a.from('x'), main.key))
  const otherWords = generateWords()
  const foreign = await linked(otherWords, await Identity.from(otherWords))
  await account.base.append([
    Dispatch.encode('@capy/revoke-device', { ...revocation, device: b4a.alloc(3) }), // its shape
    Dispatch.encode('@capy/revoke-device', { ...revocation, lineage: foreign.lineage }),
    Dispatch.encode('@capy/revoke-device', {
      ...revocation,
      proof: other.sign(signable.revocation(account.hex, revocation))
    }),
    Dispatch.encode('@capy/revoke-device', revocationOf(main, 'ab'.repeat(32), revocation))
  ])
  await account.base.update()
  t.alike(await revokedOf(view, main.key), [], 'none of those revoke anything')
  const data = 'something signed'
  const proof = phone.sign(data)
  t.ok(await signedIn(view, proof, data, main.key), 'signed by you, as of now')
  t.is(await signerIn(view, proof, data), main.hex)
  t.absent(await revokedIn(view, proof, data, main.key))
  await account.base.append([
    Dispatch.encode('@capy/revoke-device', revocation),
    // once per device, even signed anew
    Dispatch.encode(
      '@capy/revoke-device',
      revocationOf(main, account.hex, { device, lineage: phone.lineage, at: 6 })
    )
  ])
  await account.base.update()
  const revoked = await revokedOf(view, main.key)
  t.is(revoked.length, 1)
  t.ok(revoked[0].equals(phone.lineage))
  t.absent(await signedIn(view, proof, data, main.key), 'its lineage is refused from now on')
  t.is(await signerIn(view, proof, data), null)
  t.ok(await revokedIn(view, proof, data, main.key))
  t.ok(await signedIn(view, main.sign(data), data, main.hex), 'the words device still signs')
  t.absent(await signedIn(view, proof, data, 42), 'a key that is no key')
  t.absent(await signedIn(view, b4a.from('x'), data, main.key))
  // A revoked lineage can't revoke another one
  const later = await linked(words, main, [phone.lineage])
  const fromRevoked = { device: crypto.randomBytes(32), lineage: later.lineage, at: 7 }
  const signedByIt = { key: main.key, ...fromRevoked }
  signedByIt.proof = phone.sign(signable.revocation(account.hex, signedByIt))
  await account.base.append(Dispatch.encode('@capy/revoke-device', signedByIt))
  await account.base.update()
  t.is((await revokedOf(view, main.key)).length, 1, 'refused: it is revoked itself')
  t.alike(await revokedOf(null, main.key), [])
  t.alike(await revokedOf({ get: () => null }, main.key), [], 'a view that lists nothing')
  t.alike(await revokedOf(view, b4a.alloc(3)), [])
  // At most MAX_REVOKED per identity in a base
  const many = []
  for (let i = 0; i < MAX_REVOKED + 2; i++) {
    const one = await linked(words, main)
    const r = { device: crypto.randomBytes(32), lineage: one.lineage, at: 10 + i }
    many.push(Dispatch.encode('@capy/revoke-device', revocationOf(main, account.hex, r)))
  }
  await account.base.append(many)
  await account.base.update()
  t.is((await revokedOf(view, main.key)).length, MAX_REVOKED, 'no more than that')
})

test('should take what a device is, and a PIN reset, only by the rules', async (t) => {
  const words = generateWords()
  const main = await Identity.from(words)
  const other = await Identity.from(generateWords())
  const account = await openAccount(t, main)
  const view = account.view
  const hex = account.hex
  const phone = await linked(words, main)
  const writer = crypto.randomBytes(32)
  const kind = (fields, signer = main) => {
    const data = { writer, key: main.key, lineage: null, words: true, by: null, at: 5, ...fields }
    data.proof = signer.sign(signable.deviceKey(hex, data))
    return data
  }
  await account.base.append([
    Dispatch.encode('@capy/set-device-key', kind({ lineage: phone.lineage })), // words and a lineage
    Dispatch.encode('@capy/set-device-key', kind({ words: false })), // neither
    Dispatch.encode('@capy/set-device-key', kind({ words: false, lineage: b4a.from('x') })),
    Dispatch.encode('@capy/set-device-key', kind({}, other)),
    Dispatch.encode('@capy/set-device-key', { ...kind({}), key: other.key }),
    Dispatch.encode('@capy/set-device-key', { ...kind({}), proof: b4a.alloc(0) })
  ])
  await account.base.update()
  t.absent(await view.get('@capy/device-keys', { writer }), 'none of those says what it is')
  await account.base.append([
    Dispatch.encode('@capy/set-device-key', kind({ words: false, lineage: phone.lineage, at: 9 })),
    Dispatch.encode('@capy/set-device-key', kind({ at: 8 })) // older: kept out
  ])
  await account.base.update()
  const kept = await view.get('@capy/device-keys', { writer })
  t.ok(kept && kept.words === false && kept.lineage.equals(phone.lineage), 'the newest counts')

  // PIN resets: an ask comes from the asking device's own writer; an approval from another,
  // listed and not removed
  const local = account.base.local.key
  const ask = (fields = {}, signer = main) => {
    const data = { nonce: crypto.randomBytes(32), device: local, key: main.key, at: 7, ...fields }
    data.proof = signer.sign(signable.pinReset(hex, data))
    return data
  }
  const theirs = ask({ device: crypto.randomBytes(32) }) // from a writer that isn't the one asking
  const signedByOther = ask({}, other)
  const mine = ask()
  await account.base.append([
    Dispatch.encode('@capy/ask-pin-reset', theirs),
    Dispatch.encode('@capy/ask-pin-reset', signedByOther),
    Dispatch.encode('@capy/ask-pin-reset', { ...mine, device: b4a.alloc(3) }),
    Dispatch.encode('@capy/ask-pin-reset', mine),
    Dispatch.encode('@capy/ask-pin-reset', mine) // once per nonce
  ])
  await account.base.update()
  const asks = await view.find('@capy/pin-resets', {}).toArray()
  t.is(asks.length, 1, 'only the device’s own ask, once')
  const approve = (fields = {}, signer = main) => {
    const data = { nonce: mine.nonce, device: local, key: main.key, at: 8, ...fields }
    data.proof = signer.sign(signable.pinApproval(hex, data))
    return data
  }
  await account.base.append([
    // the asking device's own writer can't approve its ask
    Dispatch.encode('@capy/approve-pin-reset', approve()),
    Dispatch.encode('@capy/approve-pin-reset', approve({ device: crypto.randomBytes(32) }))
  ])
  await account.base.update()
  t.absent((await view.get('@capy/pin-resets', { nonce: mine.nonce })).approved)
  t.alike(await account.links.getPinResets(), [], 'its own ask is never for this device to answer')
  await t.exception(account.links.approvePinReset('nope'), /No such ask/)
  await t.exception(account.links.approvePinReset(b4a.toString(mine.nonce, 'hex')), /No such ask/)
  // An ask from a writer the list doesn't have, or that is too old, isn't shown
  await account.base.append(
    Dispatch.encode(
      '@capy/set-device',
      (() => {
        const entry = {
          key: theirs.device,
          name: 'Phone',
          platform: 'ios',
          origin: 'paired',
          at: 1,
          seen: 1
        }
        entry.proof = main.sign(signable.device(entry))
        return entry
      })()
    )
  )
  await account.base.update()
  t.alike(await account.links.getPinResets(), [])
  // The device-key of a removed device: its removal also says who removed it
  await account.base.append(
    Dispatch.encode('@capy/remove-device', removalOf(main, hex, theirs.device, 1))
  )
  await account.base.update()
  const by = await view.get('@capy/removed-by', { device: theirs.device })
  t.ok(by && by.by.equals(local), 'who removed it')
})

test('should keep a device file whole, and open nothing it can’t read', async (t) => {
  const dir = await t.tmp()
  const hex = (n) => b4a.toString(crypto.randomBytes(n), 'hex')
  const fields = {
    identity: hex(32),
    publicKey: hex(32),
    secretKey: hex(64),
    proof: hex(40),
    pairingSecret: hex(32)
  }
  t.ok(savedOf(fields), 'the fields, as buffers')
  t.is(savedOf({ ...fields, proof: 'abc' }), null, 'an odd hex')
  t.is(savedOf({ ...fields, identity: hex(16) }), null, 'a key of the wrong size')
  t.is(savedOf({ ...fields, proof: '' }), null, 'no proof')
  t.is(savedOf({ ...fields, proof: 'ab'.repeat(5000) }), null, 'a proof too long')
  t.is(savedOf({ ...fields, publicKey: 42 }), null)
  const optional = savedOf({ ...fields, account: 'zz', encryptionKey: hex(32) })
  t.is(optional.account, null, 'an account key that isn’t one is none')
  t.ok(optional.encryptionKey)
  // A folder where the file would be: a read error, not "no file"
  const folder = path.join(dir, 'folder.json')
  await fs.promises.mkdir(folder)
  await t.exception(new DeviceFile(folder).read())
  const big = path.join(dir, 'big.json')
  await fs.promises.writeFile(big, 'x'.repeat(70 * 1024))
  t.is(await new DeviceFile(big).read(), null, 'too big to be one')
  t.is(await new DeviceFile(big).identity(), null)
  // A sealed file that opens to another identity's fields, or to nothing
  const sealer = {
    seal: (text) => Promise.resolve(b4a.toString(b4a.from(text), 'base64')),
    open: (sealed) => Promise.resolve(b4a.toString(b4a.from(sealed, 'base64')))
  }
  const sealed = path.join(dir, 'sealed.json')
  const inside = JSON.stringify({ v: 1, ...fields })
  await fs.promises.writeFile(
    sealed,
    JSON.stringify({ v: 2, identity: hex(32), sealed: b4a.toString(b4a.from(inside), 'base64') })
  )
  t.is(await new DeviceFile(sealed, sealer).read(), null, 'another identity’s seal')
  await fs.promises.writeFile(
    sealed,
    JSON.stringify({ v: 2, identity: fields.identity, sealed: 1 })
  )
  t.is(await new DeviceFile(sealed, sealer).read(), null, 'a seal that isn’t one')
  await fs.promises.writeFile(sealed, '{"v":3}')
  t.is(await new DeviceFile(sealed, sealer).read(), null, 'a version it doesn’t know')
  t.is(await new DeviceFile(sealed).identity(), null)
})

// A view as apply sees one, in memory: get and insert by collection and key
function memoryView(entries = {}) {
  const inserted = []
  return {
    inserted,
    get: (collection, key) => Promise.resolve(entries[collection]?.(key) ?? null),
    insert: (collection, data) => {
      inserted.push({ collection, data })
      return Promise.resolve()
    }
  }
}

test('should approve a PIN reset only from another listed device, for that ask', async (t) => {
  const { applyPinApproval, applyPinReset, applyDeviceKey } = require('../workers/lib/devices')
  const words = generateWords()
  const main = await Identity.from(words)
  const other = await Identity.from(generateWords())
  const base = 'cd'.repeat(32)
  const asker = crypto.randomBytes(32)
  const approver = crypto.randomBytes(32)
  const nonce = crypto.randomBytes(32)
  const ask = { nonce, device: asker, key: main.key, at: 5, proof: b4a.alloc(64) }
  const approval = (fields = {}, signer = main) => {
    const data = { nonce, device: asker, key: main.key, at: 6, ...fields }
    data.proof = signer.sign(signable.pinApproval(base, data))
    return data
  }
  const run = async (data, { from = approver, asked = ask, listed = { removed: null } } = {}) => {
    const view = memoryView({
      '@capy/pin-resets': () => asked,
      '@capy/devices': () => listed
    })
    await applyPinApproval(data, { view, from }, main.hex, base)
    return view.inserted
  }
  t.alike(await run(approval(), { from: asker }), [], 'not from the device that asks')
  t.alike(await run({ ...approval(), device: b4a.alloc(3) }), [], 'its shape')
  t.alike(await run({ ...approval(), key: other.key }), [], 'another identity')
  t.alike(await run(approval({}, other)), [], 'another identity’s signature')
  t.alike(await run(approval(), { asked: null }), [], 'no such ask')
  t.alike(await run(approval(), { asked: { ...ask, approved: approver } }), [], 'once')
  t.alike(
    await run(approval(), { asked: { ...ask, device: approver } }),
    [],
    'another device’s ask'
  )
  t.alike(await run(approval(), { listed: null }), [], 'an approver not on the list')
  t.alike(await run(approval(), { listed: { removed: 9 } }), [], 'nor a removed one')
  const [kept] = await run(approval())
  t.ok(kept.data.approved.equals(approver) && kept.data.approvedAt === 6, 'approved')
  // No identity here: nothing at all
  const none = memoryView()
  await applyPinApproval(approval(), { view: none, from: approver }, null, base)
  await applyPinReset(ask, { view: none, from: asker }, null, base)
  await applyDeviceKey({}, { view: none, from: asker }, null, base)
  t.alike(none.inserted, [])
})

test('should refuse another identity’s revocation in the account, and a forged lineage', async (t) => {
  const words = generateWords()
  const main = await Identity.from(words)
  const otherWords = generateWords()
  const other = await Identity.from(otherWords)
  const account = await openAccount(t, main)
  const theirs = await linked(otherWords, other)
  const revocation = revocationOf(other, account.hex, {
    device: crypto.randomBytes(32),
    lineage: theirs.lineage,
    at: 3
  })
  await account.base.append(Dispatch.encode('@capy/revoke-device', revocation))
  await account.base.update()
  t.alike(await revokedOf(account.view, other.key), [], 'the account keeps its identity’s only')
  // A lineage whose signature was tampered with is no lineage
  const tampered = b4a.from(theirs.lineage)
  tampered[tampered.length - 1] ^= 1
  t.absent(sameLineage(theirs.sign('x'), 'x', tampered))
  // A device file that isn't JSON
  const dir = await t.tmp()
  const file = path.join(dir, 'device-identity.json')
  await fs.promises.writeFile(file, '{ not json')
  t.is(await new DeviceFile(file).read(), null)
})

test('should keep the device link and its lineages straight on one account', async (t) => {
  const words = generateWords()
  const main = await Identity.from(words)
  const account = await openAccount(t, main)
  account.bootstrap = (device, avoid) => bootstrapFor(words, device, avoid)
  t.is(account.links.deviceLinkState(), null, 'no link yet')
  t.exception(() => account.links.answerDeviceLink(true), /No device is waiting/)
  await t.exception(
    account.links._admit({
      device: crypto.randomBytes(32),
      writer: account.base.local.key,
      name: 'x',
      platform: ''
    }),
    /That is this device/
  )
  t.alike(await account.devices.removedInfo().then((info) => info.by), null, 'removed by nobody')
  // what a device is, by a device the list doesn't know: by nobody
  const phone = await linked(words, main)
  const kind = {
    writer: account.base.local.key,
    key: main.key,
    lineage: phone.lineage,
    words: false,
    by: crypto.randomBytes(32),
    at: Date.now() + 1000
  }
  kind.proof = main.sign(signable.deviceKey(account.hex, kind))
  const r = {
    device: crypto.randomBytes(32),
    lineage: (await linked(words, main, [phone.lineage])).lineage,
    at: 4
  }
  await account.base.append([
    Dispatch.encode('@capy/set-device-key', kind),
    Dispatch.encode('@capy/revoke-device', revocationOf(main, account.hex, r))
  ])
  await account.base.update()
  const [me] = await account.devices.getDevices()
  t.alike([me.linked, me.by], [true, null], 'linked, by a device it doesn’t know')
  t.is((await account.links.lineages()).length, 2, 'its devices’ lineages and the revoked ones')
  // An existing device asks again with its writer: refused
  await t.exception(
    account.links._admit({
      device: crypto.randomBytes(32),
      writer: kind.writer,
      name: 'x',
      platform: ''
    }),
    /That is this device/
  )
  const listed = crypto.randomBytes(32)
  const entry = { key: listed, name: 'Old', platform: '', origin: 'paired', at: 1, seen: 1 }
  entry.proof = main.sign(signable.device(entry))
  await account.base.append(Dispatch.encode('@capy/set-device', entry))
  await account.base.update()
  await t.exception(
    account.links._admit({
      device: crypto.randomBytes(32),
      writer: listed,
      name: 'x',
      platform: ''
    }),
    /already on your account/
  )
  // A link, said again for a window that opens later
  account.links.createDeviceLink()
  const said = new Promise((resolve) => account.once('device-link', resolve))
  account.refresher.resend()
  t.is((await said).state, 'open')
  // Its own PIN reset, with its ask not in the view: nothing to say
  account._pinAsk = { nonce: crypto.randomBytes(32), at: 1, expires: Date.now() + 1000 }
  await account.links._syncPinResets()
  t.ok(account._pinAsk, 'still waiting')
  // Not writable: no link, no PIN reset
  Object.defineProperty(account.base, 'writable', { configurable: true, get: () => false })
  t.exception(() => account.links.createDeviceLink(), /Still waiting/)
  await t.exception(account.links.askPinReset(), /Still waiting/)
  delete account.base.writable
})

test('should take out of a room only the writers a device claimed before its removal', async (t) => {
  // A device that came back in after it was removed (its erase couldn't run, and another device
  // of yours let it in) claims its writers anew: the removal, replayed, leaves those alone
  const me = await Identity.from(generateWords())
  const roomKey = 'ab'.repeat(32)
  const device = crypto.randomBytes(32)
  const before = { key: crypto.randomBytes(32), identity: me.key, device, since: 5 }
  const after = { key: crypto.randomBytes(32), identity: me.key, device, since: 20 }
  const another = { key: crypto.randomBytes(32), identity: me.key, device: crypto.randomBytes(32) }
  const rows = { '@capy/claims': [before, after, { ...another, since: 5 }] }
  const deleted = []
  const removed = []
  const view = {
    get: () => Promise.resolve(null),
    find: (name) => {
      const found = rows[name] || []
      return {
        toArray: () => Promise.resolve(found),
        [Symbol.asyncIterator]: async function* () {
          yield* found
        }
      }
    },
    delete: (name, row) => Promise.resolve(deleted.push(row))
  }
  const base = { removeable: () => true, removeWriter: (key) => Promise.resolve(removed.push(key)) }
  await applyRoomRemoval(removalOf(me, roomKey, device, 10), { view, base }, roomKey)
  t.alike(deleted, [before], 'the claim from before the removal goes')
  t.alike(removed, [before.key], 'and its writer')
})
