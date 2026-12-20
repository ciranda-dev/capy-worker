# A watch's push: wire format

What a Capy device sends so that an Apple Watch with no iPhone near can show a message's text from
the push alone, and how the watch opens it. Every primitive is libsodium's, as hypercore-crypto
calls it.

Notation: `BLAKE2b-256(a | b)` is `crypto_generichash` with a 32-byte output and no key over the
bytes of `a` then `b` (hypercore-crypto's `hash([a, b])`). `uint` is compact-encoding's: one byte
under 0xfd; `0xfd` + 2 bytes little-endian; `0xfe` + 4 bytes; `0xff` + 8 bytes. `buffer` is a `uint`
length then that many bytes. Hex is lowercase.

## 1. Topic

One topic per room and identity, of its own kind (`'watch'`):

| Value         | Derivation                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `NS_WATCH`    | `BLAKE2b-256(BLAKE2b-256("capy/push") \| 0x02)` (hypercore-crypto `namespace('capy/push', 3)[2]`) |
| push key      | `BLAKE2b-256(NS_WATCH \| roomEncryptionKey (32) \| identityPublicKey (32))`                       |
| discovery key | `crypto_generichash(out 32, message = "hypercore" (ASCII), key = push key)`                       |
| topic         | hex of the discovery key (64 characters), the FCM topic blind-push-gateway sends to               |

`roomEncryptionKey` is the room's Autobase encryption key, `identityPublicKey` the watch's identity
(the person's, 32 bytes). The phone's kinds are index 0 (`'message'`) and 1 (`'ring'`) of the same
namespace. `get-push-topics` answers `{ roomId, message, ring, watch }` for each open room that may
push. A muted room has no `watch`; a secure room has no entry.

Vectors (`roomEncryptionKey` = 32 × `0x01`, identity = `a1` × 32):

| Value             | Hex                                                                |
| ----------------- | ------------------------------------------------------------------ |
| `NS_WATCH`        | `701ab5c63a533ad23c89849566091fca2dea2a7dd2b67a03e9e0f586ada95e73` |
| push key          | `cf7da079e470a950921f06de9809f10801615f3d783d60403af03b6b95a2285d` |
| topic             | `b42f22d489a888817e655365999b8467127ff6838926186cc3d244213b2badfa` |
| `NS_BLIND_PUSH`   | `ec18c30f661c08998bc7a8cc6ad960d4a7ab2ceae345b01b29223175506c07ed` |
| blinding key (§2) | `e2e6a026f1d824bd1869f2d479e1a11284648a474a24e004d7fffb9ee664f533` |

## 2. The push as it arrives

The format of blind-push 1.0.2, as blind-peer 3.16.0 runs it (upstream 1.2.0 adds a `version` to the
proof's payload):

1. APNs `payload` (blind-push-gateway 1.0.0): base64 of `PushPayload` = `uint version` (3) |
   `buffer payload` | `buffer discoveryKey` (the topic's bytes; `threadId` is its base64).
2. `payload` = `nonce (24)` | `crypto_secretbox_easy(ProofPayload, nonce, blindingKey)` (16-byte tag
   first), with `blindingKey = BLAKE2b-256(NS_BLIND_PUSH | pushKey)` and
   `NS_BLIND_PUSH = BLAKE2b-256(BLAKE2b-256("blind-push") | 0x00)`. At most 1,466 sealed bytes.
3. `ProofPayload` = `buffer proof` | `uint flags` (bit 0: an extra follows) | `buffer extra`.
4. `proof` = `fixed32 discoveryKey` of the sender's writer core in the room | hypercore's
   `wire.data` message: the block at the named index when it fits (the writer's block as stored,
   encrypted by Autobase), an upgrade from 0 to the blind peer's length with its signature, and the
   core's manifest. When block and extra don't both fit, the block is dropped and the length alone
   is proved (index 0, no block). When the extra alone doesn't fit, it is dropped too (never for
   Capy's: see §5).

Skip blind-push's `readNotification` check that the writer core's `referrer` equals the push key
(Autobase sets it to the room's key); check the writer against the room's writers instead (§4).

## 3. The extra

```
extra = uint version | uint index | uint count | count × box
```

| Field     | Bytes                      | What it is                                                                                    |
| --------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| `version` | 1                          | `1`; anything else is not this format                                                         |
| `index`   | 1 (< 253), 3 (< 65,536), 5 | the message's block in the writer core the proof names by its discovery key                   |
| `count`   | 1                          | `3` from today's senders (`SLOTS`); a reader takes up to 16                                   |
| `box`     | 80 each                    | `crypto_box_seal(messageSecret (32), prekeyPublicKey)`: ephemeral X25519 key (32) \| box (48) |

So 243 bytes for a block under 253, 245 under 65,536, 247 past it. The boxes seal the message's
secret to the newest prekeys of the woken person's devices in that room, newest first (a device
still a writer there, not removed nor revoked, its prekey made within 30 days). Decoys fill up to
three: real sealed boxes of random bytes to key pairs made and dropped. The boxes are shuffled.
There is no prekey id: the watch tries each of its prekeys on each box.

To open:

1. For each box, for each of the watch's prekey key pairs in that room (newest first),
   `crypto_box_seal_open(box, publicKey, secretKey)`. The first that opens gives the 32-byte
   `messageSecret`. None opens: show nothing.
2. If the proof carries a block, its index must equal `index`. Otherwise fetch block `index` of that
   writer later.

Vector: prekey from seed 32 × `0x02` (`crypto_box_seed_keypair`), public
`60346e7c911a5f6ba154129174cafe75b294ac3bbd5549632f48cec6266f8410`, secret
`aa3c626bc9c38c8c201878ebb1d5b0b50ac40e8986c78793db1d4ef369fca1ce`. This extra (index 300) opens
with it to `messageSecret` = 32 × `0x03`:

```
01fd2c01038202a011b612de1794501b8e788c938934d94aabff6937661cb5734adab14b4e71621b040c4fc54ba8f446a5
7d7a197128b33b9eb2df44e0910ec038d285c955f3407dcdda870707af5664e0395380c9aaa68ffd00cdde56c1ac10b1c4
3b9cb1c4b4e6da498027fb584a696cd19e990eb95502441ba6c1dbb5cb69355e1f5de3bf207469232efcd052fbd1e07b4e
aff9433976698d7819e804617575702e7b4d48dd017cc48072112e8e11e0cc5bd8e85be0f449ace6a1a23299b9d106dbf7
0a78cb83345792f42e88793eef28e2f029b4a4d042dd7272d2dc304a18308e2524501867008e31c7228f2cb19f2bc53ffe
```

## 4. From the block to the text

1. Verify the proof as hypercore's `lib/fully-remote-proof.js` `verify` does (the tree signature by
   the writer's key, the manifest hashing to the core's key). The writer must be one of the room's:
   a writer with a claim (`@capy/claims`) for an identity.
2. Decrypt the block as Autobase 7.28.2 encrypts a writer's blocks and decode its `OplogMessage`.
   The node's `value` is an `@capy/add-message` record: `{ id, text: '', info, proof, box }`.
3. `textKey = BLAKE2b-256("capy/message-text" | messageSecret)`. `box` = `iv (12)` | AES-256-GCM
   ciphertext | `tag (16)`, with additional data the UTF-8 of
   `"capy/box\n" + roomKeyHex + "\n" + id` (`roomKeyHex`: the room's Autobase key in hex). It opens
   to JSON: `{ text }`, plus `files`, `preview`, `big`, `caption` or a poll's fields when the
   message has them.
4. The record's `proof` is the identity's signature (keet-identity-key) over
   `signable.sealed(roomKeyHex, id, info, box)`: who wrote it.

Vector: `messageSecret` = 32 × `0x03` gives `textKey`
`aea2554a3fbf7856c685afdb1e69d3c104d755f43f71671922431ddbb7f1f8d2`. With room key `cd` × 32 and id
`001762000000000-0a0b0c0d`, the box
`504a96688169c9af3e6454dd9b0ea941d3f033463596aac07632d3ec61f917ff31bb9b363a0c6142f0f5cce81c9dbd37004130a3c9d5ff36`
opens to `{"text":"Hi from the wrist"}`.

## 5. Size

Budget: 1,466 sealed bytes. The extra (243 to 247 bytes) always fits: the least room left for it
without the block was 695 bytes. A block is about 580 to 600 bytes plus its text, and the proof
grows with the writer's tree, so a block kept at one writer length can be dropped at the next (1,023
against 1,024). Then the watch shows the text once it fetches block `index`.

## 6. Who is woken

Only once the app names the watch's blind peers (`{ type: 'blind-peers', keys, push, watch }`; the
watch app is another bundle, so its own gateway). For each message the device writes, after the
phones' pushes, to the room's members except who left, is kept out, is online there now or is the
sender's own identity: 64 at most, one push per topic a second at most. Never for a secure room,
never to someone with no prekey in the room.

## 7. What the watch must do

- Be a device of the account with a writer in each room. Publish its own prekey there
  (`@capy/set-prekey`, signed by its identity proof, a new one a day, each private half kept until
  `LIFETIME` + `HOLD`, then destroyed): senders only seal to prekeys the room holds.
- Hold, per room: the room's key and encryption key, its own prekey pairs, the room's writers and
  claims, and what Autobase needs to decrypt a writer's blocks.
- Subscribe to its topics and drop a muted room's topic. A deleted message never arrives by push.
- Write as a light writer ([capy-watch](https://github.com/ciranda-dev/capy-watch)'s `DESIGN.md`):
  its own core, appended through its gateway. Its first block in a room has one causal head, the
  one the link's `added` message gives for that room (the block of the device's writer that added
  it), and later blocks none: unlinked, a member's Autobase can order that block before the add
  and skip it. Never claim its writer: the missing `@capy/claims` entry is how members tell a light
  writer.
- Append to a room's writer (and keys core) only once the link's status for that room says `added`:
  the words device first files the writer with the blind peers as
  `{ target: room key, referrer: room key, priority: 1 }`.

Members keep a room's light writers open (their join from no revoked lineage; 32 a room at most, 4
of one person's) and call `base.hintWakeup` on each append. A watch whose lineage is revoked is let
go and its later blocks are refused in apply.
