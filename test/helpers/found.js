const g = require('../../workers/lib/ground')

const TALK = [
  { key: 'k-ana', name: 'Ana', startMs: 1000, text: 'Okay, so are we shipping the beta?' },
  {
    key: 'k-bruno',
    name: 'Bruno',
    startMs: 6000,
    text: 'Yes, we ship the beta on Friday, no more changes.'
  },
  { key: 'k-bruno', name: 'Bruno', startMs: 12000, text: "I'll write the installer by Monday." },
  { key: 'k-ana', name: 'Ana', startMs: 20000, text: 'Who owns the migration budget?' },
  { key: 'k-bruno', name: 'Bruno', startMs: 24000, text: 'No idea, we need to check.' }
]

const lines = g.linesOf(TALK)

module.exports = { TALK, lines }
