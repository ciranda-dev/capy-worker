# capy-worker

**English** · [简体中文](README.zh-CN.md)

The Pear-end of [Capy](https://capy.ciranda.dev): the Bare worker every Capy app runs, on the desktop and on the phone.

[![status: beta](https://img.shields.io/badge/status-beta-orange)](#status)
[![license: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](#license)
[![runtime: Bare](https://img.shields.io/badge/runtime-Bare-lightgrey)](https://github.com/holepunchto/bare)

## What it is

Capy splits the Pear way: a **Pear-end** (the peer-to-peer logic, the rules and the storage, in a Bare worker) and a
**UI** per platform that talks to it over one IPC pipe (Pear docs: "Runtime and languages → One codebase, many
platforms: the Pear-end pattern", "One core, many platforms", "Workers"). This package is the Pear-end: rooms, calls,
files, devices, the updater and the on-device AI. It follows Holepunch's
[hello-pear-worker](https://github.com/holepunchto/hello-pear-worker) "Shared Cross-Platform Backend": the backend in
a module of its own, and each app's `workers/main.js` just requires it, as hello-pear-react-native's
`workers/main.js` is `require('hello-pear-worker')`.

- [capy](https://github.com/ciranda-dev/capy) (Electron) spawns its `workers/main.js`, `workers/qvac.js` and
  `workers/pdf.js`, which are `require('capy-worker')`, `require('capy-worker/qvac')` and
  `require('capy-worker/pdf')`, with `PearRuntime.run(path, [six args])`.
- [capy-mobile](https://github.com/ciranda-dev/capy-mobile) (React Native) bundles the same files with `bare-pack`
  and starts them as worklets.
- [capy-watch](https://github.com/ciranda-dev/capy-watch) uses its modules for the protocol: linking a watch, the
  rooms' wire and their messages.

Nothing in the worker changes per platform. `isBareKit` (`workers/lib/runtime.js`, over `which-runtime`) picks what differs on a phone, and this
package's own `imports` map makes its `require('pear-runtime')` resolve to `pear-mobile` on iOS, Android and the
simulator (Bare resolves `imports` from the package.json that contains the requiring file, so the map here is the one
that counts, wherever the package is installed; Pear docs: "Pear Mobile OTA → Two entry points, one package").

## Install

It is not on npm. An app depends on a tag of this repository:

```json
"capy-worker": "github:ciranda-dev/capy-worker#v1.4.3"
```

## Quick start

An app's `workers/main.js` is one line, and the host spawns that file as `/workers/main.js`:

```js
require('capy-worker')
```

## API

| Specifier                  | File                    | Who uses it                                                                                                                                                              |
| -------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `capy-worker`              | `workers/main.js`       | each app's `workers/main.js` (the host spawns that file as `/workers/main.js`)                                                                                           |
| `capy-worker/qvac`         | `workers/qvac.js`       | each app's `workers/qvac.js` (spawned as `/workers/qvac.js`)                                                                                                             |
| `capy-worker/pdf`          | `workers/pdf.js`        | each app's `workers/pdf.js`: the one place a presented PDF is read, in a process of its own                                                                              |
| `capy-worker/lib/<name>`   | `workers/lib/<name>.js` | pure modules the host shares (`updates`, `autoupdate`, `linux-install`, `redact`, `mcp-relay` in Electron's main), the feedback inbox (`inbox`), the app's tests and e2e |
| `capy-worker/spec/<name>`  | `spec/<name>/index.js`  | the app's e2e attacker (`dispatch`)                                                                                                                                      |
| `capy-worker/package.json` | `package.json`          | anyone reading its version                                                                                                                                               |

Only `workers/` and `spec/` are installed (`files`): the tests and the generator stay here.

## Contracts with the apps

- **The six-arg spawn.** Every worker gets the same positional args, in this order: `updates`,
  `version`, `upgrade`, bundle name (`productName` + extension), storage dir, installed app path
  (`Bare.argv[2..7]` on the desktop, `[0..3]` on a phone). A phone adds a seventh, `multicast`
  (`[6]`, with the storage dir and app path left empty for their defaults): `'true'` when its
  build may use the local network's multicast; anything else keeps a phone in `public` from
  moving to the local network by itself. Config of its own (blind peers, relays, the feedback key,
  models) comes over the pipe, never argv.
- **The specifier** `'/workers/main.js'` (and `'/workers/qvac.js'`) is the app's file that requires
  this package; it names the IPC channels and stays as it is.
- **The pipe**: FramedStream frames, the legacy plain strings (`updating`, `updated`,
  `pear:applyUpdate`, `pear:updateApplied`, `pear:shutdown`) matched exactly, everything else
  JSON with a `type`.
- **The parent** (`workers/lib/orphan.js`): on a computer each worker stops once the app
  that spawned it is gone, as it does on `pear:shutdown`: its pipe ending, closing or failing, or
  its parent's pid no longer being the one it started with (or that process gone). So the host
  spawns it itself (`PearRuntime.run`), never through a process that exits after starting it.
- **Dependencies**: every module a file under `workers/` requires is in this package.json's
  `dependencies` (one that only arrives as another package's dependency works until that package
  goes away).
- **Node built-ins** under `workers/` need an `imports` entry (`fs` → `bare-fs`, `path` →
  `bare-path`, `crypto` → `bare-crypto`, `dgram` → `bare-dgram`, `os` → `bare-os`; `events` →
  `bare-events` is there for the tests): Bare
  has no `events`, `fs` and the rest. A missing entry works in Node and fails in Bare, often only
  in a packaged app.
- **The network** (`workers/lib/bootstrap.js`, `workers/lib/lan.js`): the window lists bootstrap
  nodes and picks a mode with `get-bootstrap`, `add-bootstrap`, `remove-bootstrap`,
  `set-bootstrap-mode` and `test-bootstrap-node`, and hears `bootstrap`; a change counts from the
  next start (`restart: true` until then). `public` is HyperDHT's network plus the nodes listed,
  `private` the nodes listed alone, and `nearby` a DHT of the devices on the local network: each
  one runs a node of it and finds the others by multicast (group 239.255.70.79, port 49740,
  TTL 1), and the swarm also starts from the nodes listed. In `nearby`, `bootstrap` also says
  `nearby: { host, nodes, blocked, failed }`: the address it uses, the nodes it hears (its own
  included), whether this computer may not send on the local network, and whether it could not
  start; the same fields come as a `nearby` message as the worker starts and each time one of
  them changes. There the `network` status is `nearby` once the swarm's DHT holds a node of the
  local network (`checking` before), and `offline` when it is blocked, could not start or no node
  answers a test. In `public` a computer, and a phone started with `multicast`, moves to the local
  network by itself when its DHT goes offline and none of the swarm's bootstrap nodes answers a
  ping; from there it pings them every 15 s and on each network change, and goes back when one
  answers, never while its DHT is suspended, when its pings fail anyway. `nearby` and the
  `network` status are then filled in the same way, and a `nearby` message with no fields says it
  is not on the local network.
- **Push** (`workers/lib/push.js`): what a device writes in a room, or a call it starts,
  asks the room's blind peers (blind-peering's `sendNotification`) to push an encrypted Hypercore
  proof to each member who isn't online, by Holepunch's blind-push and blind-push-gateway, never for
  a secure room. The app's `{ type: 'blind-peers', keys, push, watch, voip }` names in `push` the blind peers
  started with a push gateway (`--push-gateway-key`); none named, every one is asked, and one without
  a gateway drops it. A phone asks `{ type: 'get-push-topics' }` and gets `{ type: 'push-topics',
topics: [{ roomId, message, ring, watch }] }`, its own identity's opaque topics of each open room that may
  push; it leaves out the rooms it muted. `watch` (`workers/lib/watchpush.js`) is an Apple
  Watch's topic, missing for a room muted on the account's list: a message's push there carries its
  secret sealed to the person's own devices in blind-push's `extra`, and goes only through the blind
  peers the app names in `{ type: 'blind-peers', keys, push, watch }` (none named, none goes). Its
  wire format is [docs/watch-push.md](docs/watch-push.md). A ring, a call's start and nothing else, also goes,
  by a request of its own, to the blind peers named in `voip` (also in `keys`; none named, none goes), whose
  gateway sends it as an Apple VoIP push the phone rings with.
- **Linking an Apple Watch** ([capy-watch](https://github.com/ciranda-dev/capy-watch), `workers/lib/watchlink.js`,
  `spake2.js`, `watchchannel.js`): on the device that keeps the words, the person types the code the watch
  shows; this device announces the four digits' topic, the watch looks it up and dials through its
  non-custodial dht-relay, and on one channel of that connection the two run SPAKE2 from the six
  characters, then Noise. Accept sends the account and a snapshot of its open rooms; the watch's
  room writers come back and are added as any device's. The app drives the link with
  `watch-link-start { nameplate, secret, again? }`, `watch-link-accept`, `watch-link-decline`,
  `watch-link-cancel` and `get-watch-link`; it hears `watch-link-state`. With `again: true`, from any
  device of the account, the link is for a watch it already has: its device key, proven in Noise, must be the
  one its lineage attests, nobody is asked, it is added to the rooms joined since, and its states carry
  `again: true`. A watch that asks for them gets, once it is added, the keys of its rooms' messages from
  before its link, newest first and from where its last link got to, in batches inside the link's Noise
  (`watchhistory.js`), never a secure room's. capy-watch's
  `DESIGN.md` describes the link, and its `vectors/link.json` holds test vectors of it. A new watch's
  key has to be signed from the words: a linked device can only extend its own lineage, whose
  revocation would then remove the watch and the device together.
- **Sending the 24 words to another device** (`workers/lib/wordsend.js`): from a device that keeps
  them, `words-send-start { device }` (the device's key in hex) offers them to one linked device of the
  same identity, never a watch, and cancels a send already going; `device-link-answer { accept: true,
words: true }` does the same for a device as it is added (a send that can't start then says
  `failed` with a `why`). The sender opens a protomux channel on each of its swarm connections,
  Noise-encrypted end to end, its id derived per connection; each side sends nothing but a proof of
  the identity's pairing secret, bound to that connection's handshake and to its own connection key,
  until it has checked the other side's. The offer is signed under the identity by a device that keeps
  the words (the receiver refuses one signed with any linked lineage the account lists), and the words go only after the named device signs that same handshake with the key
  of the lineage the account lists for it. That device hears `words-offer` (`offered`, `taking`,
  `taken`, `declined`, `expired`, `cancelled`, `failed`) and answers `words-offer-accept { id }` (the offer it shows) or
  `words-offer-decline`; on accept it checks the words open its identity, keeps them as words typed
  into it (sealed where the app seals them), drops its device file and signs in again from them as
  the same device. The sender hears `words-send-state` (`waiting`, with `slow` after a minute,
  `asked`, `sending`, `sent`, `declined`, `expired` after 10 minutes, `cancelled`, `failed`) and
  stops with `words-send-cancel`; `get-words-send` says where a send stands (`none` once it ended) and `get-words-offer` where the last offer does. The
  words never go into a log or the account's records. The device's old linked lineage is not
  revoked, since that would drop what it signed with it: its key goes with its device file.
- **Contacts** (`workers/lib/account-contacts.js`, `contactpost.js`): a contact needs both sides. `contact-save
{ link }` (a `capy://contact/<z32 key>/<z32 secret>` link or a key; answers `contact-saved { key, link }`) sends a
  contact request, or accepts theirs; the other side sees an offer of `kind` `contact` and answers
  `contact-offer-answer { id, accept }`. Each entry of `contacts` has `state`: `mutual`, `sent`, `asked` or
  null, besides its own private `nickname` and `note`. `set-contact { key, saved: false }` cancels or removes on
  your side only (answers `contact-set { key }`); `blocked` also drops their requests without a word.
  `contact-direct { key, text }` opens a room of two (`info.direct`): a mutual contact joins it by itself; anyone
  else gets a message request (`kind` `dm` with that first `text`, up to 1000 characters) to reply to, and until
  they do the room takes no more messages (`get-rooms` `direct: { key, name, waiting }`). `contact-add-to-room
{ roomId, keys }` sends each person an invite of the room for their identity alone (`for` on its `@capy/invites`
  record; the member that answers the pairing refuses another identity and marks it `used` once they join), or a
  secure room's current invite from its owner (offers of `kind` `room`). Nobody joins anything by themselves but a
  mutual contact's direct room; at most 50 offers wait for an answer. Requests going out and coming in are signed
  records of the account, so every device of it delivers and answers them. The link's secret is kept in the account
  (`get-contact-card`, `reset-contact-link`): only who got it, or someone you asked, can find the account's devices,
  on a topic derived from it. Another link for someone you have one for replaces it only once their devices answer on
  it, and an ask nobody takes in 30 days ends (a contact request as if cancelled). A `capy/contact` channel opens only where a room proved the person or on their link's topic, and nothing is sent before the other end proves it is them: found on that
  topic, its id keyed by the secret, the one called proving who it is first; or proven by a shared room on that
  connection, its id keyed by the callee's key. Nothing a blocked key sends is answered. Entries list the organizations a
  person is in (`orgs`, from the extension's `directory()`). A message with a contact link carries `contact` and
  `contactLink`.
- **A watch's blocks in the room** (`workers/lib/lightwriters.js`): a watch writes as a
  light writer that Autobase 7.28.2 doesn't look at by itself, so every member's device holds each
  of a room's unclaimed plain writers (a watch never claims) and hints it to the room's Autobase on
  each append, and an indexer acks it; the words device files the watch's writer with the blind
  peers under the room before the watch hears it was added (`Mirror#fileWatchWriter`), and the
  worker's one protomux-wakeup (`workers/main.js`, every room's Autobase and blind-peering on it)
  carries a blind peer's announcements. [docs/watch-push.md](docs/watch-push.md) §7.
- **The extension** (`workers/lib/optional.js`): `workers/main.js` requires `capy-enterprise` when
  the app installs it beside this package, and only then (one that is there and fails to load stops
  the start). The `require` names the package where it is written, so `bare-pack` packs it into a
  phone's worker; an app built without it packs with `--defer capy-enterprise`. Each account calls its `open(account)` once it is open and keeps what that returns as
  `account.extension` (an `open` that throws is logged, and the account opens without it): its
  `erasable()` (`[{ base, cores, namespaces, autobase, writers }]`, each as a room's, `writers` the keys of its base's writers besides the bootstrap) goes into Log out and
  erase, left out like a room another identity here is in too, and its `close()` runs with the
  account's. For an account whose `open` failed, the package's own `erasable(account)`, when it
  has one, says the same; one that throws is logged and the rest is erased. Its records are on the account's list, `@capy/extension-records` (`{ id, value }`, by
  `@capy/add-extension-record`): the first one by id counts, a merge brings them along, and the
  account reads nothing in them. The window hears whether it is there, and for someone signed in
  whether it opened for their account, in every `identity` message (`enterprise: true | false`).
  Its own files go in `account.extensionDir`, a folder of that identity's that Log out and erase
  removes (`null` when the app keeps none). The account also gives it the app's `relays`,
  `dhtBootstrap` (the DHT nodes this run started from, `undefined` for HyperDHT's own) and
  `release` (this worker's version).
  A window message of a type the core doesn't take goes to its `request(msg)` for a signed-in
  account, and what that returns is the answer (an error carries the message's `orgId`); what the
  account emits as `extension` goes to the window while that account is signed in.
  Before a room's device lets someone new in, it asks the extension's `admits(roomKey, identity)`
  (`identity` is `null` for a join without one; a room shared between two organizations says who):
  `false` turns them away, `null` leaves the answer to another of the room's devices (as every
  room does while the extension isn't open, also when it failed to open, and when it throws),
  anything else lets them in as
  before. It answers from what the device holds, at once.
  Its `suspend()` and `resume()` follow the app going to the background and back, also while a log
  out holds the account aside, and run once as each account opens; the worker calls one at a time,
  never before the one it follows has settled, and a `resume()` with nothing paused does nothing.
  Coming back, its `resume()` starts once the app's swarm has resumed (or failed to), so a lookup it
  starts then is heard.
- **Find a time from a calendar** (`workers/lib/ics.js`, `calendars.js`): the app imports an `.ics` file
  with `import-calendar { file, tz, ref }` (a path the person picked on this device, and their time zone for
  floating and all-day times), lists with `get-calendars` and removes with `remove-calendar { id }`; each
  answers `calendars { locked, calendars: [{ id, name, at, events, partial }] }` (`calendar-imported { ref,
calendar }` first for an import, `calendar.replaced` when it took the place of one of the same name).
  `partial` counts the repeating events whose rule Capy can't follow, kept at their first time only. Only each
  event's times are kept, per identity, sealed by the app's keychain through `seal` when it has one; `locked`
  says the file's key didn't open, and an import then starts the list again.
  `answer-from-calendar { roomId, proposalId, ref }` answers every time of a proposal from them (busy is No,
  tentative or marked free is If needed, no event is Yes) through the same answer as `answer-times`, and replies
  `calendar-answered { roomId, ref, proposalId, answers }`: only the answers reach the room.
- **AI tools** (`workers/lib/mcp-bridge.js`, `mcp.js`, `mcp-tools.js`, `mcp-relay.js`): on a computer the
  person shares rooms with AI tools one by one (`set-ai-tools-room { roomId, on }`, `ai-tools-off`,
  `get-ai-tools`; the window hears `ai-tools { rooms, clients, reads }`), never a secure room, kept per identity
  on this device only. While a room is shared, the worker listens on a local socket (a named pipe with a new name each start on Windows) and
  writes `{ path, token }` to `mcp.json` (0600) in the storage dir the app passed; the app's `--mcp` runs
  `mcp-relay`, which says the token first and then carries the MCP client's newline-delimited JSON-RPC (the
  stdio framing, both protocol eras). The tools only read, and only the shared rooms.
- **`autobase` is pinned exactly** (7.28.2): `workers/lib/refuse.js` relies on how that version
  opens its writers' cores, and
  `workers/lib/lost.js` on how it appends (a writer behind its record never writes again there), and
  `Room#addMessage` on the length an append resolves with (a watch's push names the message's block,
  `test/watch-push.js`).

## Layout

| Path                                                           | What it is                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workers/main.js`                                              | The room worker (`capy-worker`): the updater (`pear-runtime`, or `pear-mobile` on a phone), the swarm, the Corestore, every room, call, file and device, the pipe.                                           |
| `workers/qvac.js`                                              | The AI worker (`capy-worker/qvac`): QVAC's models, transcripts, minutes, your notes' points, translation, Ask, profile photo edits and reading aloud, on this device, with its parts in `workers/qvac-*.js`. |
| `workers/pdf.js`                                               | The PDF worker (`capy-worker/pdf`): PDFium compiled to WebAssembly (`workers/pdf-engine.js`, built by `addons/pdfium`); it holds no key, no store and nothing of the rooms.                                  |
| `workers/events.js`, `web.js`, `previews.js`, `backgrounds.js` | Parts of the room worker: the session's events, the link previews' only network, photo and video previews, call backgrounds.                                                                                 |
| `workers/lib/`                                                 | The logic, one module per area, at 100% test coverage.                                                                                                                                                       |
| `spec/`, `schema.js`, `schema/`                                | The HyperDB/Hyperdispatch schema (`spec/` is generated by `npm run build:db` from `schema.js` and the records in `schema/`; never edit `spec/` by hand; a new operation or collection goes last).            |
| `test/`                                                        | brittle tests for `workers/lib/`, in Node with coverage and in Bare; network tests use a local `hyperdht/testnet`.                                                                                           |

## How it fits

| Repository                                                              | What it is                                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [capy](https://github.com/ciranda-dev/capy)                             | The desktop app for macOS, Windows and Linux (Electron)                                             |
| [capy-mobile](https://github.com/ciranda-dev/capy-mobile)               | The phone app for iPhone and Android (Expo, React Native)                                           |
| [capy-watch](https://github.com/ciranda-dev/capy-watch)                 | The Apple Watch app, on Bare                                                                        |
| **capy-worker** (this one)                                              | The Pear-end every app runs: rooms, calls, files, devices and the on-device AI                      |
| [capy-watch-gateway](https://github.com/ciranda-dev/capy-watch-gateway) | The relay that carries a watch to the peer-to-peer network over HTTP, without custody               |
| [capy-kit](https://github.com/ciranda-dev/capy-kit)                     | A company's own servers for Capy: blind relay, blind peer, bootstrap nodes, watch and push gateways |

Capy Enterprise (organizations, roles, seats and licenses for a company) is a commercial extension of capy-worker, made by Ciranda: [capy.ciranda.dev/enterprise](https://capy.ciranda.dev/enterprise).

## Development

```sh
npm install
npm test          # brittle: Node with coverage, then Bare
npm run lint      # prettier --check . && lunte
npm run format
npm run build:db  # regenerate spec/ after changing schema.js
```

CI (`.github/workflows/integrate.yml`, Holepunch's module CI) runs on every push to `main` and every pull request, on
Linux: Security (`npm audit --omit=dev --audit-level=high`), Lint, and Test (`test:node`, then
`.github/scripts/coverage.js`, which fails unless every file in `workers/lib/` is at 100% statements, branches,
functions and lines, then `test:bare`).

With the desktop app beside it (`../capy`), install this checkout there over the pinned tag:

```sh
cd ../capy && npm install --no-save ../capy-worker
```

The app's `.npmrc` sets `install-links=true`, so npm copies this package into its `node_modules` with its
dependencies hoisted, the same shape a git dependency has (what gets packaged is what users get). Run it again after
each change. Never link it into the app (`npm link`, `--install-links=false`): npm then drops this package's
dependencies from the app's tree, and a packaged app would miss them. A phone build bundles it again
(`npm run bundle:bare` in capy-mobile) after every change: a stale bundle fails silently.

A release is a tag here (`vX.Y.Z`, or `vX.Y.Z-rc.N`) that the apps then pin. [CONTRIBUTING.md](CONTRIBUTING.md)
says how to send a change.

## Status

Beta. The Capy apps pin the tag they were tested with.

## Help

For help or a question, write to support@ciranda.dev. For a bug or an idea, open an
[issue](https://github.com/ciranda-dev/capy-worker/issues). For a security problem, see [SECURITY.md](SECURITY.md); for
a privacy question, write to privacy@ciranda.dev; for Capy Enterprise, a license or a quote, write to hello@ciranda.dev.

## License

[AGPL-3.0-only](LICENSE). Third-party code keeps its own license: [NOTICE](NOTICE) names what in this
package comes from others and stays under their licenses: the worker's structure from Holepunch's
hello-pear-worker and the AI worker's from hello-pear-qvac-tui (Apache License 2.0), the QR code
encoder after Project Nayuki's (MIT) and the BIP-39 wordlist (MIT). The licenses of its dependencies
are in the app's THIRD-PARTY-NOTICES.txt (the app's `scripts/notices.js`). The Capy and Myna names and logos are Ciranda's ([TRADEMARKS.md](TRADEMARKS.md)): a fork must use its own. Contributions are accepted under the [CLA](CLA.md).

Capy Enterprise is available under a commercial license from Ciranda: https://capy.ciranda.dev/enterprise
