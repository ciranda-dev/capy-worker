# A watch's push: the wire format

What a Capy device sends so that an Apple Watch with no iPhone near can show a message's text from
the push alone (capy-watch), and how the watch opens it. The sender's side is
`workers/lib/watchpush.js` (the `extra`), `workers/lib/push.js` (the topic and who is woken) and
`account.roomList._wake` / `account.roomList.getPushTopics` (`workers/lib/account-rooms.js`); every value below is checked by
`test/push.js` and `test/watch-push.js`. This is what capy-watch's watch
opens; nothing here is new cryptography: every primitive is libsodium's, as hypercore-crypto
calls it.

Notation: `BLAKE2b-256(a | b)` is libsodium's `crypto_generichash` with a 32-byte output and no
key over the bytes of `a` then `b` (hypercore-crypto's `hash([a, b])`); `uint` is compact-encoding's
(one byte under 0xfd; `0xfd` + 2 bytes little-endian; `0xfe` + 4 bytes; `0xff` + 8 bytes); `buffer` is a
`uint` length then that many bytes; hex is lowercase.

## 1. What the watch subscribes to

One topic per room and identity, its own kind (`'watch'`), never the phone's two:

| Value         | Derivation                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `NS_WATCH`    | `BLAKE2b-256(BLAKE2b-256("capy/push") \| 0x02)` (hypercore-crypto `namespace('capy/push', 3)[2]`) |
| push key      | `BLAKE2b-256(NS_WATCH \| roomEncryptionKey (32) \| identityPublicKey (32))`                       |
| discovery key | `crypto_generichash(out 32, message = "hypercore" (ASCII), key = push key)`                       |
| topic         | hex of the discovery key (64 characters), the FCM topic blind-push-gateway sends to               |

`roomEncryptionKey` is the room's Autobase encryption key, `identityPublicKey` the watch's own
identity (the person's, 32 bytes). The phone's kinds are index 0 (`'message'`) and 1 (`'ring'`) of the
same namespace and did not change. `get-push-topics` answers `{ roomId, message, ring, watch }` for
each open room that may push; a room the account's list says is muted has no `watch` (the watch has
no app of its own to leave it out, as the phone's does), and a secure room has no entry.

Vectors (`roomEncryptionKey` = 32 × `0x01`, identity = `a1` × 32):

| Value             | Hex                                                                |
| ----------------- | ------------------------------------------------------------------ |
| `NS_WATCH`        | `701ab5c63a533ad23c89849566091fca2dea2a7dd2b67a03e9e0f586ada95e73` |
| push key          | `cf7da079e470a950921f06de9809f10801615f3d783d60403af03b6b95a2285d` |
| topic             | `b42f22d489a888817e655365999b8467127ff6838926186cc3d244213b2badfa` |
| `NS_BLIND_PUSH`   | `ec18c30f661c08998bc7a8cc6ad960d4a7ab2ceae345b01b29223175506c07ed` |
| blinding key (§2) | `e2e6a026f1d824bd1869f2d479e1a11284648a474a24e004d7fffb9ee664f533` |

## 2. The push as it arrives

Holepunch's blind-push, as the room's blind peer runs it (read here at blind-push 1.0.2, the
version this package's blind-peer 3.16.0 installs; the format is the blind peer's, so the kit
follows the version the team's blind peer runs: upstream 1.2.0 adds a `version` to the proof's
payload):

1. APNs `payload` (blind-push-gateway 1.0.0): base64 of `PushPayload` = `uint version` (3) |
   `buffer payload` | `buffer discoveryKey` (the topic's bytes; `threadId` is its base64).
2. `payload` = `nonce (24)` | `crypto_secretbox_easy(ProofPayload, nonce, blindingKey)` (16-byte
   tag first), with `blindingKey = BLAKE2b-256(NS_BLIND_PUSH | pushKey)` and
   `NS_BLIND_PUSH = BLAKE2b-256(BLAKE2b-256("blind-push") | 0x00)`. At most 1,466 sealed bytes.
3. `ProofPayload` = `buffer proof` | `uint flags` (bit 0: an extra follows) | `buffer extra`.
4. `proof` = `fixed32 discoveryKey` of the sender's writer core in the room | hypercore's
   `wire.data` message: the block at the index the sender named when it fits (its value is the
   writer's block as stored, encrypted by Autobase), an upgrade from 0 to the blind peer's length
   with its signature, and the core's manifest. When block and extra don't both fit, blind-push
   drops the block and proves the length alone (index 0, no block); when the extra alone doesn't
   fit, it drops the extra too (Capy's never reaches that: see §5).

blind-push's own `readNotification` also requires the writer core's `referrer` user data to equal
the push key; Capy's push keys are per identity and never the writer's referrer (Autobase sets it to
the room's key), so the watch checks the writer against the room's writers instead (§4).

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

So 243 bytes for a block under 253, 245 under 65,536, 247 past it. The three boxes are the message's
secret (shred.js) sealed to the newest prekeys (keybox.js) of the woken person's own
devices in that room, the newest first (a device still a writer there, not removed nor revoked, its
prekey made within 30 days), and decoys where they have fewer than three: real sealed boxes of
random bytes to key pairs made for them and dropped. They are shuffled. There is no prekey id: a
keys core's copy (`{ prekey, box }`) names its prekey because a block there holds up to 128; here the
watch tries each of its own prekeys on each box.

To open:

1. For each box, for each of the watch's own prekey key pairs in that room (the newest first),
   `crypto_box_seal_open(box, publicKey, secretKey)`; the first that opens gives the 32-byte
   `messageSecret`. None: the push is someone else's or a decoy-only one never sent; show nothing.
2. If the proof carries a block, its index must equal `index`; otherwise the block is fetched later
   as block `index` of that writer.

Vector: prekey from seed 32 × `0x02` (`crypto_box_seed_keypair`), public
`60346e7c911a5f6ba154129174cafe75b294ac3bbd5549632f48cec6266f8410`, secret
`aa3c626bc9c38c8c201878ebb1d5b0b50ac40e8986c78793db1d4ef369fca1ce`; this extra (index 300) opens with
it to `messageSecret` = 32 × `0x03`:

```
01fd2c01038202a011b612de1794501b8e788c938934d94aabff6937661cb5734adab14b4e71621b040c4fc54ba8f446a5
7d7a197128b33b9eb2df44e0910ec038d285c955f3407dcdda870707af5664e0395380c9aaa68ffd00cdde56c1ac10b1c4
3b9cb1c4b4e6da498027fb584a696cd19e990eb95502441ba6c1dbb5cb69355e1f5de3bf207469232efcd052fbd1e07b4e
aff9433976698d7819e804617575702e7b4d48dd017cc48072112e8e11e0cc5bd8e85be0f449ace6a1a23299b9d106dbf7
0a78cb83345792f42e88793eef28e2f029b4a4d042dd7272d2dc304a18308e2524501867008e31c7228f2cb19f2bc53ffe
```

## 4. From the block to the text

1. Verify the proof as hypercore's `lib/fully-remote-proof.js` `verify` does (the tree signature by
   the writer's key, the manifest hashing to the core's key), and that the writer is one of the
   room's: a writer with a claim (`@capy/claims`) for an identity.
2. Decrypt the block as Autobase 7.28.2 encrypts a writer's blocks and decode its `OplogMessage`;
   the record is the node's `value`, an `@capy/add-message` (spec/dispatch):
   `{ id, text: '', info, proof, box }`.
3. `textKey = BLAKE2b-256("capy/message-text" | messageSecret)`; `box` = `iv (12)` | AES-256-GCM
   ciphertext | `tag (16)`, with additional data the UTF-8 of `"capy/box\n" + roomKeyHex + "\n" + id`
   (`roomKeyHex`: the room's Autobase key in hex). It opens to JSON: `{ text }`, and `files`, `preview`,
   `big`, `caption` or a poll's fields when the message has them.
4. The record's `proof` is the identity's signature (keet-identity-key) over
   `signable.sealed(roomKeyHex, id, info, box)` (identity.js): who wrote it.

Vector: `messageSecret` = 32 × `0x03` gives `textKey`
`aea2554a3fbf7856c685afdb1e69d3c104d755f43f71671922431ddbb7f1f8d2`; with room key `cd` × 32 and id
`001762000000000-0a0b0c0d`, the box
`504a96688169c9af3e6454dd9b0ea941d3f033463596aac07632d3ec61f917ff31bb9b363a0c6142f0f5cce81c9dbd37004130a3c9d5ff36`
opens to `{"text":"Hi from the wrist"}`.

## 5. Size, measured

2026-11-06, macOS 26.7.1, Node 24.21.0; blind-push 1.0.2, hypercore 11.39.0, autobase 7.28.2. A room
of two members (Ana writes, Bo is woken); Ana's writer filled to the length with blocks every device
skips, then one message of ASCII text; its watch push made by blind-push's own `createNotification`
(what the blind peer runs) with the real extra, sealed to Bo's real prekey, and every boundary checked
against `createNotification` itself; `test/watch-push.js` makes two such pushes on every run (a short
text that keeps its block, and one too long for it that keeps only the extra) and reads them back.
Budget: 1,466 sealed bytes. "Slack": how many more ASCII characters the text could have and still keep
the block beside the extra (each one adds a byte to the block).

| Writer length | Text | Box | Block | Sealed, block | Sealed, no block | Max extra beside block | Max extra, no block | Extra | Watch push | Block kept | Extra kept | Slack |
| ------------: | ---: | --: | ----: | ------------: | ---------------: | ---------------------: | ------------------: | ----: | ---------: | :--------: | :--------: | ----: |
|             5 |   20 |  59 |   597 |           860 |              292 |                    603 |               1,171 |   243 |      1,104 |    yes     |    yes     |   362 |
|             6 |  100 | 139 |   678 |           977 |              292 |                    486 |               1,171 |   243 |      1,221 |    yes     |    yes     |   245 |
|             7 |  200 | 239 |   781 |         1,080 |              330 |                    383 |               1,133 |   243 |      1,324 |    yes     |    yes     |   142 |
|            11 |   20 |  59 |   602 |           901 |              330 |                    562 |               1,133 |   243 |      1,145 |    yes     |    yes     |   321 |
|            12 |  100 | 139 |   683 |         1,018 |              292 |                    445 |               1,171 |   243 |      1,262 |    yes     |    yes     |   204 |
|            13 |  200 | 239 |   782 |         1,081 |              330 |                    382 |               1,133 |   243 |      1,325 |    yes     |    yes     |   141 |
|           101 |   20 |  59 |   603 |           938 |              366 |                    525 |               1,097 |   243 |      1,182 |    yes     |    yes     |   284 |
|           102 |  100 | 139 |   684 |         1,055 |              366 |                    408 |               1,097 |   243 |      1,299 |    yes     |    yes     |   167 |
|           103 |  200 | 239 |   784 |         1,155 |              402 |                    308 |               1,061 |   243 |      1,399 |    yes     |    yes     |    67 |
|           127 |   20 |  59 |   604 |         1,047 |              474 |                    416 |                 989 |   243 |      1,291 |    yes     |    yes     |   175 |
|           128 |  100 | 139 |   685 |         1,164 |              256 |                    299 |               1,207 |   243 |      1,408 |    yes     |    yes     |    58 |
|           129 |  200 | 239 |   786 |         1,049 |              294 |                    414 |               1,169 |   243 |      1,293 |    yes     |    yes     |   173 |
|         1,001 |   20 |  59 |   610 |         1,073 |              494 |                    390 |                 969 |   245 |      1,319 |    yes     |    yes     |   147 |
|         1,002 |  100 | 139 |   689 |         1,190 |              494 |                    273 |                 969 |   245 |      1,436 |    yes     |    yes     |    30 |
|         1,003 |  200 | 239 |   789 |         1,290 |              532 |                    175 |                 931 |   245 |        778 |     no     |    yes     |   −70 |
|         1,023 |   20 |  59 |   609 |         1,186 |              608 |                    277 |                 855 |   245 |      1,432 |    yes     |    yes     |    34 |
|         1,024 |  100 | 139 |   690 |         1,305 |              262 |                    160 |               1,201 |   245 |        508 |     no     |    yes     |   −85 |
|         1,025 |  200 | 239 |   790 |         1,061 |              302 |                    402 |               1,161 |   245 |      1,307 |    yes     |    yes     |   159 |
|        10,001 |   20 |  59 |   619 |         1,048 |              460 |                    415 |               1,003 |   245 |      1,294 |    yes     |    yes     |   172 |
|        10,002 |  100 | 139 |   707 |         1,174 |              460 |                    289 |               1,003 |   245 |      1,420 |    yes     |    yes     |    46 |
|        10,003 |  200 | 239 |   807 |         1,274 |              498 |                    191 |                 965 |   245 |        744 |     no     |    yes     |   −54 |
|        16,383 |   20 |  59 |   633 |         1,370 |              768 |                     95 |                 695 |   245 |      1,014 |     no     |    yes     |  −150 |
|        16,384 |  100 | 139 |   712 |       no room |              262 |                    n/a |               1,201 |   245 |        508 |     no     |    yes     |   n/a |
|        16,385 |  200 | 239 |   812 |         1,083 |              302 |                    380 |               1,161 |   245 |      1,329 |    yes     |    yes     |   137 |

What it says: a message's block is about 580 to 600 bytes plus its text (the box is the text and 39
bytes, the identity's signature 203); the proof grows with the roots of the writer's tree and the
block's path, so the same message keeps its block at one length and not at the next (1,023 against
1,024). The extra always fits: the least room left for an extra without the block was 695 bytes (at
16,383). The block fits beside it in 19 of these 24 cases, every 20-character text but at 16,383. When
it doesn't, the watch has the secret and the block's place and shows the text only once it can fetch
the block. A writer's length is everything that device wrote in the room: messages,
receipts, reactions, a prekey a day, talking times in calls.

## 6. Who is woken, and when

- Only once the app names the blind peers that forward a watch's pushes:
  `{ type: 'blind-peers', keys, push, watch }` (`Mirror#setWatchPushKeys`; none named, none goes). The
  watch app is another bundle than the phone's, and a gateway sends to one `apns-topic`, so a watch's
  pushes need a blind peer with a gateway of their own.
- For each message this device writes (`Room#addMessage` says `posted` with its block), after the
  phones' pushes for it, to the same people: the room's members but who left, is kept out, is online
  there now or is the sender's own identity, 64 at most; at most one push per topic a second.
- Never for a secure room; never to someone with no prekey in the room; no topic for a muted room.

What each hop sees: the blind peer (which builds the payload from the request) the push key, the
writer and index it already proves, and three opaque boxes, never how many of them are real; the
gateway, Firebase and Apple a sealed payload of a size that doesn't depend on the person's devices.
None of them can open a box: only a device holding that prekey's private half, which it destroys
once its 30 days and their hold are over (keybox.js), as a keys core's copies.

## 7. What the watch must do that this package doesn't

- Be a device of the account with a writer in each room, and publish its own prekey there
  (`@capy/set-prekey`, signed by its identity proof, a new one a day, each private half kept until
  `LIFETIME` + `HOLD` and then destroyed, as `KeyBox` does): senders only seal to prekeys the room
  holds.
- Hold, per room: the room's key and encryption key, its own prekey pairs there, the room's writers
  and claims, and what Autobase needs to decrypt a writer's blocks.
- Subscribe to its topics (FCM topics on watchOS, or a sender of the watch's own) and take a muted
  room's topic off; a deleted message ("Delete for everyone") never reaches it by push, so a shown
  notification stays until the watch learns of the delete.
- Append to a room's writer (and keys core) only once the link's status for that room says `added`
  (§8): before that, the words device hasn't filed the writer with the blind peers under the room.

## 8. The watch's blocks reaching the room

A watch writes in a room as a light writer ([capy-watch](https://github.com/ciranda-dev/capy-watch)'s `DESIGN.md`): its own core,
blocks with no causal heads, appended through its gateway, which no member ever connects to.
Autobase 7.28.2 doesn't look at such a writer by itself once it has processed it, so this package does three things:

1. **Filed under the room first** (`Mirror#fileWatchWriter`, `workers/lib/blind.js`): on the words
   device, `account.links._addWatchWriters` files each writer it added with the blind peers, `{ target:
room key, referrer: room key, priority: 1 }`, and waits for it (all rooms at once, 5 s at most;
   a blind peer offline takes it later) before the watch hears its statuses. A blind peer keeps the
   referrer of the first request that names a core (blind-peer 3.16.0), and the gateway files the
   same core with none, so this has to come first. The link's `writers` message carries no keys
   core, so the watch's keys core isn't filed here (the gateway files it, with no referrer; members
   read it when they need a secret, nobody is woken for it).
2. **One protomux-wakeup for the worker** (`workers/main.js`): every open room's Autobase sits on it
   (Autobase's `wakeup` option; a secure room keeps its own), blind-peering is given it (its
   documented `wakeup` option), and every swarm connection is added to it next to the store's
   replication, as `base.replicate` would. A blind peer's announcement of a writer it keeps under a
   room then reaches that room's Autobase (`test/watch-wakeup.js`).
3. **Held and hinted by every member's device** (`workers/lib/lightwriters.js`): the room's light
   writers (`@capy/writers` entries no `@capy/claims` entry claims, their join from no revoked
   lineage, plain writers of the system, not refused here; 32 a room at most, 4 of one person's)
   have their core kept open, and on each append `base.hintWakeup` is called (again every 200 ms at
   most until the system has the writer at that length, 100 times at most), then `base.ack()` on a
   device that is an indexer of the room. A member's device can't tell a watch by its platform (only
   its person's account lists `watchos`), so the missing claim is the signal: every Capy app claims
   its own writer, and a watch never does.

The blind peer's wakeup alone isn't enough: it announces a core's growth only to members that don't
replicate it already, and a member's mirror keeps every writer that opened, so a member usually does
and then never looks at it; its block then stayed out in 4 of 4 runs (`test/watch-wakeup.js`, with
`lightwriters.js` off). With all three: applied at the room owner's 20 to 45 ms after the watch's
append and at the other member's within 60 ms, through a blind peer, every run; through a gateway
replicated directly with the members, 10 to 30 ms and 10 to 40 ms. A watch whose lineage is revoked
is let go at the next look (within a second) and its later blocks are refused in apply as before.
