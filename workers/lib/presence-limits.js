// Past VOICES others in a call only some voices reach the window; a voice that starts comes with
// its last PREROLL 20 ms frames, past the voice detector's 60 ms
const VOICES = 16
const PREROLL = 5

const PROBE_PEOPLE = 3 // people one test goes to at once, one device each
const ECHOING = 2 // tests taken here at once
const ECHO_ASKS = { count: 6, window: 60000 } // tests one person may ask of this side
const ECHO_MAX = 4096 // datagrams one test taken here sends back

module.exports = { VOICES, PREROLL, PROBE_PEOPLE, ECHOING, ECHO_ASKS, ECHO_MAX }
