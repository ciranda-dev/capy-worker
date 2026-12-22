const runtime = require('which-runtime')

// Bare Kit 3 no longer defines the BareKit global that which-runtime checks; on a phone Bare only runs in Bare Kit
// until https://github.com/holepunchto/which-runtime/pull/9 is released
const isBareKitOf = (r) => r.isBareKit || (r.isBare && (r.isIOS || r.isAndroid))

module.exports = { ...runtime, isBareKit: isBareKitOf(runtime), isBareKitOf }
