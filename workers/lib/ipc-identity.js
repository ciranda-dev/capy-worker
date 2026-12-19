module.exports = function identityMessages({ session, updates, reply }) {
  return {
    // Settings → About's Updates box: the update as it goes, pushed when it changes
    'get-update-status': () => {
      reply({ type: 'update-status', ...updates.status() })
    },
    // "Open Capy now" on the splash, while a launch after an update goes on to the
    // newest version: the update goes on in the card instead (a phone has no chain). Its
    // update-status says so
    'update-chain-skip': () => {
      updates.skipChain?.()
    },
    'new-words': () => {
      reply({ type: 'new-words', words: session.newWords() })
    },
    'create-identity': async (msg) => {
      await session.create({ name: msg.name, look: msg.look })
    },
    'restore-identity': async (msg) => {
      await session.restore(msg.words)
    },
    // The words here are sealed and didn't open (the identity says wordsLocked): try
    // again, as the keychain may answer now; the identity says who is here either way
    'open-words': async () => {
      await session.openWords()
    },
    // One account on many devices: while this one waits for another of yours, start
    // fresh or type a link code; on any, the list of devices, a code, a removal
    'start-fresh': () => {
      session.startFresh()
    },
    'use-link-code': (msg) => {
      session.useLinkCode(msg.code)
    },
    'link-code': () => {
      reply({ type: 'link-code', ...session.requireAccount().opener.linkCode() })
    },
    // Adding a device. On the new device: ask with a link, stop, try again
    'link-device': async (msg) => {
      await session.linkDevice(msg.link)
    },
    'stop-linking': async () => {
      await session.stopLinking()
    },
    'retry-link': () => {
      session.retryLink()
    },
    'get-link-status': () => {
      reply({ type: 'link-status', ...(session.linkStatus() || { state: 'none' }) })
    },
    // ...and on the device that keeps the words: the link (with its QR code), the answer to
    // the device that used it, Cancel link, and where it stands
    'device-link-start': () => {
      reply({ type: 'device-link', ...session.requireAccount().links.createDeviceLink() })
    },
    'device-link-answer': (msg) => {
      session.requireAccount().links.answerDeviceLink(msg.accept === true)
    },
    'device-link-cancel': () => {
      session.requireAccount().links.cancelDeviceLink()
    },
    'get-device-link': () => {
      const state = session.account?.links.deviceLinkState() || { state: 'none' }
      reply({ type: 'device-link-state', ...state })
    },
    // Linking an Apple Watch on the device that keeps the words (watchlink.js): the
    // code the watch shows typed here, the person's answer, Cancel, and where it stands
    'watch-link-start': (msg) => {
      reply({
        type: 'watch-link-state',
        ...session.requireAccount().links.createWatchLink({
          nameplate: msg.nameplate,
          secret: msg.secret
        })
      })
    },
    'watch-link-accept': () => {
      session.requireAccount().links.answerWatchLink(true)
    },
    'watch-link-decline': () => {
      session.requireAccount().links.answerWatchLink(false)
    },
    'watch-link-cancel': () => {
      session.requireAccount().links.cancelWatchLink()
    },
    'get-watch-link': () => {
      const state = session.account?.links.watchLinkState() || { state: 'none' }
      reply({ type: 'watch-link-state', ...state })
    },
    // Recovery from the saved words file (S13): the path main's open dialog gave; the worker
    // reads it, so the words never pass through the window
    'restore-from-file': async (msg) => {
      await session.restoreFromFile(msg.path)
    },
    // Forget the words here (c9): this device goes on as a linked one
    'forget-words-here': async () => {
      await session.forgetWords()
    },
    // A PIN reset, asked of your other devices or proved with the 24 words (checked
    // here and never kept); and an answer to another device's ask
    'pin-reset-ask': async () => {
      reply({ type: 'pin-reset-asked', ...(await session.askPinReset()) })
    },
    'pin-reset-stop': () => {
      session.stopPinReset()
    },
    'pin-reset-words': async (msg) => {
      await session.checkPinWords(msg.words)
    },
    'pin-reset-approve': async (msg) => {
      await session.requireAccount().links.approvePinReset(msg.nonce)
      reply({ type: 'pin-reset-approved', nonce: msg.nonce })
    },
    'get-pin-resets': async () => {
      reply({ type: 'pin-resets', asks: await session.requireAccount().links.getPinResets() })
    },
    'get-devices': async () => {
      reply({ type: 'devices', devices: await session.requireAccount().devices.getDevices() })
    },
    'remove-device': async (msg) => {
      await session.requireAccount().devices.removeDevice(msg.key)
    },
    // A name of your own for a device ('' takes it off); the list follows
    'rename-device': async (msg) => {
      await session.requireAccount().devices.renameDevice(msg.key, msg.name)
    },
    // The ones that were let in and never opened
    'remove-unopened-devices': async () => {
      reply({
        type: 'unopened-removed',
        count: await session.requireAccount().devices.removeUnopened()
      })
    },
    wordlist: () => {
      reply({ type: 'wordlist', words: session.wordlist })
    },
    'get-words': async () => {
      reply({ type: 'words', words: await session.getWords() })
    },
    // Erase, the log out that also removes all this device kept of the identity
    logout: async (msg) => {
      await session.logout({ erase: msg.erase === true })
    },
    'set-profile': async (msg) => {
      await session.setProfile({
        name: msg.name,
        look: msg.look,
        status: msg.status,
        photo: msg.photo
      })
    },
    'check-name': (msg) => {
      reply({ type: 'name-check', name: msg.name, ...session.checkName(msg.name) })
    }
  }
}
