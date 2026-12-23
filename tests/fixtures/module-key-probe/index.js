// A module for tests/integration/stow-smoke.test.ts. It reports what its
// factory received, so the test can check the key the worklet derives for it.

const toHex = (bytes) => bytes === null ? null : Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

// The keys handed to the factories that failed, by the name in their config.
const keysOfFailedFactories = {}

function createProbe (ctx) {
  const received = { context: Object.keys(ctx).sort(), key: toHex(ctx.key) }
  // Kept, to be read again once the construction has ended.
  const key = ctx.key

  return {
    report: () => ({ ...received, keyAfterConstruction: toHex(key) }),
    keysOfFailedFactories: () => Object.fromEntries(
      Object.entries(keysOfFailedFactories).map(([name, kept]) => [name, toHex(kept)])
    )
  }
}

module.exports = createProbe

// Reads the key only after its first await.
module.exports.createAfterAwait = async (ctx) => {
  await new Promise((resolve) => setTimeout(resolve, 10))
  return createProbe(ctx)
}

module.exports.createThrowing = (ctx) => {
  keysOfFailedFactories[ctx.config.name] = ctx.key
  throw new Error('The factory failed')
}

module.exports.createRejecting = async (ctx) => {
  keysOfFailedFactories[ctx.config.name] = ctx.key
  await null
  throw new Error('The factory failed after an await')
}
