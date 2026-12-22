module.exports = function identityMessages({ session, updates, reply }) {
  return {
    'get-update-status': () => {
      reply({ type: 'update-status', ...updates.status() })
    },
    'update-chain-skip': () => {
      updates.skipChain?.()
    },
    'system-resume': () => {
      updates.woke?.()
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
    'open-words': async () => {
      await session.openWords()
    },
    'start-fresh': () => {
      session.startFresh()
    },
    'use-link-code': (msg) => {
      session.useLinkCode(msg.code)
    },
    'link-code': () => {
      reply({ type: 'link-code', ...session.requireAccount().opener.linkCode() })
    },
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
    'device-link-start': () => {
      reply({ type: 'device-link', ...session.requireAccount().links.createDeviceLink() })
    },
    'device-link-answer': (msg) => {
      session.requireAccount().links.answerDeviceLink(msg.accept === true, {
        words: msg.words === true
      })
    },
    'device-link-cancel': () => {
      session.requireAccount().links.cancelDeviceLink()
    },
    'get-device-link': () => {
      const state = session.account?.links.deviceLinkState() || { state: 'none' }
      reply({ type: 'device-link-state', ...state })
    },
    'watch-link-start': (msg) => {
      reply({
        type: 'watch-link-state',
        ...session
          .requireAccount()
          .links.createWatchLink(
            { nameplate: msg.nameplate, secret: msg.secret },
            { again: msg.again === true }
          )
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
    'words-send-start': async (msg) => {
      reply({
        type: 'words-send-state',
        ...(await session.requireAccount().links.sendWords(msg.device))
      })
    },
    'words-send-cancel': () => {
      session.requireAccount().links.cancelWordsSend()
    },
    'get-words-send': () => {
      const state = session.account?.links.wordsSendState() || { state: 'none' }
      reply({ type: 'words-send-state', ...state })
    },
    'words-offer-accept': (msg) => {
      const id = typeof msg.id === 'string' ? msg.id : null
      session.requireAccount().links.answerWordsOffer(true, id)
    },
    'words-offer-decline': () => {
      session.requireAccount().links.answerWordsOffer(false)
    },
    'get-words-offer': () => {
      const state = session.account?.links.wordsOfferState() || { state: 'none' }
      reply({ type: 'words-offer', ...state })
    },
    'get-watch-link': () => {
      const state = session.account?.links.watchLinkState() || { state: 'none' }
      reply({ type: 'watch-link-state', ...state })
    },
    'restore-from-file': async (msg) => {
      await session.restoreFromFile(msg.path)
    },
    'forget-words-here': async () => {
      await session.forgetWords()
    },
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
    'rename-device': async (msg) => {
      await session.requireAccount().devices.renameDevice(msg.key, msg.name)
    },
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
    logout: async (msg) => {
      await session.logout({ erase: msg.erase === true })
    },
    'set-profile': async (msg) => {
      await session.setProfile({
        name: msg.name,
        look: msg.look,
        status: msg.status,
        clears: msg.clears,
        photo: msg.photo
      })
    },
    'check-name': (msg) => {
      reply({ type: 'name-check', name: msg.name, ...session.checkName(msg.name) })
    }
  }
}
