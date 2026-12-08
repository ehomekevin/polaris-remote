import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

// Exercise the callbacks actually registered by AppProvider without starting Electron or any real listeners.
const registrations = new Map()
for (const filename of ['AppContext.tsx', 'useSecondScreenController.ts']) {
  const file = new URL('../src/context/' + filename, import.meta.url)
  const source = ts.createSourceFile(file.pathname, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  function visit(node) {
    let callback
    let name
    if (ts.isVariableDeclaration(node)) {
      name = node.name.getText(source)
      if (['unsubMedia', 'unsubMsg', 'unsubLanMsg', 'handleSecondScreenRtcSignal'].includes(name)) {
        callback = node.initializer.arguments[0]
      }
    } else if (ts.isBinaryExpression(node) && node.left.getText(source) === 'secondScreenHubHandlerRef.current' && ts.isArrowFunction(node.right)) {
      name = 'hubMessage'
      callback = node.right
    }
    if (callback) {
      const { outputText } = ts.transpileModule('(' + callback.getText(source) + ')', { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
      registrations.set(name, new vm.Script(outputText))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

async function verifyRtcReceiver(scope) {
  const channels = []
  const offers = []
  const input = JSON.stringify({ type: 'mouse_move', nx: 0.5, ny: 0.5 })
  function channel(label) {
    const dc = Object.assign(new EventTarget(), { label, closed: false, close() { this.closed = true } })
    channels.push(dc)
    return dc
  }
  class PeerConnection {
    addTrack() { return {} }
    createDataChannel(label) { return channel(label) }
    async createOffer() { return { type: 'offer', sdp: 'mock' } }
    async setLocalDescription(offer) { this.localDescription = offer }
  }
  Object.assign(scope, {
    ssDisplayAttachedRef: { current: true }, stopSecondScreenRtcPeers() {},
    acquireSecondScreenRtcStream: async () => ({ getVideoTracks: () => [{}] }),
    settingsRef: { current: {} }, ssTransportRef: { current: { mode: 'lan' } },
    RTCPeerConnection: PeerConnection, secondScreenRtcPeersRef: { current: new Map() },
    ssSend: msg => offers.push(msg), transitionSecondScreen() {}, SECOND_SCREEN_STATES: {},
  })
  const signal = registrations.get('handleSecondScreenRtcSignal').runInContext(scope)
  await signal('local', 'receiver', { kind: 'request' })
  const { pc } = scope.secondScreenRtcPeersRef.current.get('receiver')
  assert.equal(offers.at(-1).signal.kind, 'offer', 'display negotiation continues')
  const hostOpened = channels.length
  for (const label of ['input', 'control', 'arbitrary']) pc.ondatachannel?.({ channel: channel(label) })
  for (const dc of channels) {
    const message = new MessageEvent('message', { data: input })
    dc.onmessage?.(message)
    dc.dispatchEvent(message)
  }
  assert.equal(scope.injections.length, 0, 'RTC messages never reach native input')
  assert.equal(hostOpened, 0)
  assert.ok(channels.every(dc => dc.closed), 'every incoming data channel closes regardless of label')
}

export async function verifyAppEvents(cloudSecondScreenEnabled) {
  const frames = []
  const lanFrames = []
  const handled = []
  const client = { send: frame => frames.push(frame) }
  const lanClient = { send: frame => lanFrames.push(frame) }
  const sessionClient = { current: () => lanClient }
  const scope = vm.createContext({
    cloudSecondScreenEnabled, client, lanClient, handleControllerSignalingMsg: () => false,
    secondScreenHubHandlerRef: { current: (message, source) => handled.push(source) },
    secondScreenClientRef: sessionClient, secondScreenRef: { current: { active: true, token: 'local', virtualDisplayId: 7, displayAttached: true } },
    secondScreenWatchdogRef: { current: null }, secondScreenFramesRef: { current: 1 },
  })
  const message = { type: 'second_screen:rtc' }
  await registrations.get('unsubMsg').runInContext(scope)(message)
  await registrations.get('unsubLanMsg').runInContext(scope)(message)
  assert.deepEqual(handled, cloudSecondScreenEnabled ? [client, lanClient] : [lanClient])

  const injections = []
  scope.injections = injections
  scope.window = { easyRemoteNative: { injectInput: async cmd => { injections.push(cmd); return { ok: true } } } }
  scope.secondScreenHubHandlerRef.current = registrations.get('hubMessage').runInContext(scope)
  const input = { type: 'second_screen:input', token: 'local', receiverKey: 'tv-granted', payload: { type: 'mouse_down' } }
  await registrations.get('unsubMsg').runInContext(scope)(input)
  await registrations.get('unsubLanMsg').runInContext(scope)(input)
  assert.equal(injections.length, 0, 'relayed display input never reaches the renderer native bridge')
  await verifyRtcReceiver(scope)

  const onFrame = registrations.get('unsubMedia').runInContext(scope)
  const packet = { streamId: 'ss_local', packetType: 1 }
  onFrame(packet)
  sessionClient.current = () => null
  onFrame(packet)
  assert.deepEqual(lanFrames.map(f => f.type), ['second_screen:frame'])
  assert.deepEqual(frames.map(f => f.type), cloudSecondScreenEnabled ? ['second_screen:frame'] : [])
}
