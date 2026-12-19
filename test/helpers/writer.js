// A process that writes in a room until it is killed (test/lost.js): `node writer.js <dir>` opens
// (or creates) the room kept in <dir>, says "writing" and then appends messages as fast as it can,
// for the test to end it with SIGKILL at any moment, as a force-stop or a crash ends the app
const path = require('path')
const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const { KeyStore } = require('../../workers/lib/shred')
const { createSwarms } = require('./index')

async function main() {
  const dir = process.argv[2]
  const [swarm] = await createSwarms({ teardown() {} }, 1)
  const store = new Corestore(path.join(dir, 'store'))
  const keys = new KeyStore(path.join(dir, 'keys.json'))
  const room = new Room(store, swarm, { prekeys: null, keys })
  await room.ready()
  process.stdout.write('writing\n')
  for (let i = 0; ; i++) await room.messages.addMessage('message ' + i, { at: Date.now() })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
