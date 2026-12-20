const DESKTOP = 'AI tools are in Capy for computers'

module.exports = function aiToolsMessages({ mcp, reply }) {
  const bridge = () => {
    if (!mcp) throw new Error(DESKTOP)
    return mcp
  }
  return {
    'get-ai-tools': () => {
      reply({ type: 'ai-tools', ...bridge().state() })
    },
    'set-ai-tools-room': async (msg) => {
      await bridge().setRoom(msg.roomId, msg.on)
    },
    'ai-tools-off': async () => {
      await bridge().off()
    }
  }
}
