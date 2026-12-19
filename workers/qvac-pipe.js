const FramedStream = require('framed-stream')

const pipe = new FramedStream(Bare.IPC)
let quitting = false

const send = (msg) => {
  if (!quitting) pipe.write(JSON.stringify(msg))
}

function quit() {
  quitting = true
}

function counted(done, total) {
  return { percentage: Math.round((done / total) * 100), done, total }
}

module.exports = {
  pipe,
  send,
  quit,
  counted,
  get quitting() {
    return quitting
  }
}
