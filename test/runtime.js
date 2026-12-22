const test = require('brittle')
const { isBareKitOf } = require('../workers/lib/runtime')

test('a phone counts as Bare Kit without the BareKit global (Bare Kit 3)', (t) => {
  t.is(isBareKitOf({ isBareKit: false, isBare: true, isIOS: true, isAndroid: false }), true)
  t.is(isBareKitOf({ isBareKit: false, isBare: true, isIOS: false, isAndroid: true }), true)
})

test('a desktop or Node stays off Bare Kit', (t) => {
  t.is(isBareKitOf({ isBareKit: false, isBare: true, isIOS: false, isAndroid: false }), false)
  t.is(isBareKitOf({ isBareKit: false, isBare: false, isIOS: false, isAndroid: false }), false)
})

test('should pass which-runtime through, with its own isBareKit', (t) => {
  const runtime = require('../workers/lib/runtime')
  const which = require('which-runtime')
  t.is(runtime.platform, which.platform)
  t.is(runtime.arch, which.arch)
  t.is(runtime.isBareKit, false)
})

test('the BareKit global still counts', (t) => {
  t.is(isBareKitOf({ isBareKit: true, isBare: true, isIOS: false, isAndroid: false }), true)
})
