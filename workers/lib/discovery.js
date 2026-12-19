// Looking a topic up again soon after joining it. Hyperswarm looks a topic up (and announces
// it) when it's joined, then only every 10 minutes and up to 2 more (hyperswarm/lib/
// peer-discovery.js REFRESH_INTERVAL, RANDOM_JITTER), or at once after a network change. A lookup
// finds only the records the DHT's nodes already hold, and nothing tells a device of one that
// lands later, so two apps that join the same room at the same moment, as when both reopen
// together, each look before the other's announce is in and then miss each other for those 10
// minutes (found by the chat e2e; on a testnet, two swarms that join one topic at the same instant
// missed each other every time, test/finding.js). So a room looks again a few times in its first
// minute.
//
// This is the stack's own route, as Holepunch uses it (research-connectivity.md): the
// Pear docs' `discovery.refresh()` "reannounces or re-looks up with the topic's existing
// client/server configuration" (docs.pears.com/p2p/reference/building-blocks/hyperswarm,
// swarm.status); Hyperswarm's own test finds a server that announced after a client's lookup with
// it (test/swarm.js, "refreshing a peer discovery instance discovers new server"); and Holepunch's
// snake example calls it again after a 5 s timer when an announce didn't flush. Hyperswarm has no
// option for its interval and no newer way to do it (the latest). After the first minute
// the members keep finding each other by the stack itself: one that comes later finds the others
// with its own lookup, a dropped link is dialed again by the swarm, and a device met before is
// joined by key (peers.js), as long as the swarm keeps dialing (below)
//
// Looking again while someone in the call has no link here (at
// the test meeting "Daily ASF" two of three people stayed "not connected" to each other until the
// third closed Capy). Hyperswarm dials a device again by itself only a few times: after a failed
// dial it waits about 5, 15 and 15 s (1, 5 and 15 s for a device it was connected to), and after
// the fourth failure in a row a device joined by key is dialed again only 10 minutes later, and
// one a topic found not at all until the topic is looked up again, 10 minutes later too
// (hyperswarm 4.17.2 lib/retry-timer.js _selectRetryTimer, BACKOFF_X). Sooner only when something
// else makes it go over the devices it keeps by key (index.js _attemptClientConnections), as
// another connection closing does: the third person leaving. So two people whose first dials
// failed stayed apart through the call, even once a way between them was open again
// (test/finding.js). While this device is in a call where someone has no link to it (presence.js
// unlinked: someone it has in the call says they seat them), the room looks its topic up again,
// MISSING apart, with the same docs' `discovery.refresh()`: the lookup finds that person's device,
// which the swarm dials at once, its failed dials forgotten (index.js _handlePeer resets their
// count), as it dials any device a topic finds (through a blind relay after a failed hole-punch,
// relays.js). Nothing new is sent to anyone, and it stops once nobody in the call is out of reach
const AGAIN = [5000, 20000, 60000] // ms after joining
// ms from someone in the call having no link here to the first look, then between the next ones,
// the last again and again: past Hyperswarm's own retries (above), one lookup and announce of the
// room's topic every 30 s at most, and only while someone is missing
const MISSING = [10000, 20000, 30000]

// Calls discovery.refresh() after each delay; returns a function that stops the rest
function lookAgain(discovery, delays = AGAIN) {
  const timers = delays.map((ms) => {
    const timer = setTimeout(() => {
      discovery.refresh().catch(noop) // the swarm may be closing
    }, ms)
    timer.unref() // a look never keeps a phone's worker from going idle
    return timer
  })
  return () => {
    for (const timer of timers) clearTimeout(timer)
  }
}

// The looks of a call (MISSING, above): tick() goes with the call's tick (account-call-state.js
// _tick, every second in a call), told whether someone in the call has no link to this device now,
// and calls look() when one is due. Once nobody is missing, the next one missing starts from the
// first delay
class Missing {
  constructor(look, delays = MISSING) {
    this.look = look
    this.delays = delays
    this.next = null // when the next look is due, while someone is missing
    this.looks = 0 // looks since someone went missing
  }

  tick(missing, now = Date.now()) {
    if (!missing) {
      this.next = null
      this.looks = 0
      return
    }
    if (this.next === null) this.next = now + this.delays[0]
    if (now < this.next) return
    this.looks++
    this.next = now + this.delays[Math.min(this.looks, this.delays.length - 1)]
    this.look()
  }
}

function noop() {}

module.exports = { lookAgain, AGAIN, Missing, MISSING }
