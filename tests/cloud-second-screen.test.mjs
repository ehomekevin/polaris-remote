import { verifyReceiverBuild, verifyReceiverShortcut } from './second-screen-shortcut.mjs'
import { verifyAppEvents } from './second-screen-app-events.mjs'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const hub = 'https://hub.example.invalid'
const endpoint = 'http://device.example.invalid'
const ref = (current = null) => ({ current })
const originalFetch = globalThis.fetch
const flag = 'VITE_CLOUD_SECOND_SCREEN'
const originalFlag = process.env[flag]

async function verify(enabled) {
  if (enabled) process.env[flag] = 'true'
  else delete process.env[flag]
  const vite = await createServer({
    configFile: false, envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    plugins: [{
      name: 'second-screen-test-context', enforce: 'pre',
      resolveId(id) { if (id.endsWith('/context/AppContext')) return '\0test-context' },
      load(id) { if (id === '\0test-context') return 'export const useApp = () => ({ secondScreen: globalThis.window.testSecondScreen || {} })' },
    }],
  })
  try {
    const { SecondScreenView } = await vite.ssrLoadModule('/src/components/secondscreen/SecondScreenView.tsx')
    const { useSecondScreenController } = await vite.ssrLoadModule('/src/context/useSecondScreenController.ts')
    const flags = await vite.ssrLoadModule('/src/data/cloudSecondScreen.ts')
    await verifyAppEvents(flags.cloudSecondScreenEnabled)
    globalThis.window = {}
    const html = renderToStaticMarkup(React.createElement(SecondScreenView))
    assert.equal(html.includes('开启无线副屏</button>') || /<button[^>]*>开启无线副屏/.test(html), enabled)
    if (!enabled) assert.match(html, /打开电脑提供的直连地址/)

    for (const deviceReady of [false, true]) {
      const calls = []
      const deviceClient = {}
      const cloudClient = { getHttpBaseUrl: () => hub, getUrl: () => hub + '?hub=sample' }
      window.easyRemoteNative = {
        lanSecondScreenSession: async () => deviceReady
          ? { ok: true, session: { token: 'device', lanUrl: endpoint } }
          : { ok: false },
      }
      window.easyRemoteNative.openScreenRecordingSettings = () => {}
      window.testSecondScreen = { lastError: flags.deviceEndpointUnavailable }
      const offline = renderToStaticMarkup(React.createElement(SecondScreenView))
      assert.match(offline, /重试设备直连/)
      assert.doesNotMatch(offline, /去开启屏幕录制/)
      window.testSecondScreen = { lastError: 'macOS 未授予 Electron 屏幕录制权限' }
      assert.match(renderToStaticMarkup(React.createElement(SecondScreenView)), /去开启屏幕录制/)
      delete window.testSecondScreen
      assert.match(renderToStaticMarkup(React.createElement(SecondScreenView)), /<button[^>]*>开启无线副屏/)
      globalThis.fetch = async (url, init) => {
        calls.push([url, init.method])
        return Response.json({ session: { token: 'cloud' } })
      }
      const state = ref({ direction: 'landscape' })
      const client = ref()
      let controller
      function Host() {
        controller = useSecondScreenController({
          clientId: 'host', getLanSecondScreenTransport: () => ({ port: 9446, client: deviceClient }),
          signalingRef: ref(cloudClient), secondScreenClientRef: client, secondScreenRef: state,
          setSecondScreen: update => { state.current = typeof update === 'function' ? update(state.current) : update },
          secondScreenRtcPeersRef: ref(new Map()), secondScreenRtcStreamRef: ref(), secondScreenPendingScreenRef: ref(),
          secondScreenWatchdogRef: ref(), secondScreenFallbackRef: ref(), pushToast() {},
        })
        return null
      }
      renderToStaticMarkup(React.createElement(Host))
      await controller.startWirelessSecondScreen()
      if (deviceReady) {
        assert.equal(state.current.lanUrl, endpoint)
        assert.equal(client.current(), deviceClient)
        assert.deepEqual(calls, [])
      } else if (enabled) {
        assert.equal(state.current.active, true)
        assert.equal(client.current(), cloudClient)
        assert.deepEqual(calls, [[hub + '/api/v1/second-screen/session?hub=sample', 'POST']])
        assert.match(state.current.lanUrl, /token=cloud&hub=sample/)
      } else {
        assert.equal(client.current(), null)
        assert.deepEqual(calls, [])
        assert.equal(state.current.connecting, false)
        assert.equal(state.current.active, false)
        assert.match(state.current.lastError, /设备端点不可用/)
        // The same controller can retry after the device endpoint recovers.
        window.easyRemoteNative.lanSecondScreenSession = async () => ({ ok: true, session: { token: 'device', lanUrl: endpoint } })
        await controller.startWirelessSecondScreen()
        assert.equal(state.current.lanUrl, endpoint)
        assert.deepEqual(calls, [])
      }
    }
  } finally {
    await vite.close()
  }
}

try {
  await verifyReceiverBuild()
  await verifyReceiverShortcut()
  await verify(false)
  await verify(true)
  console.log('Cloud second-screen UI and transport checks passed.')
} finally {
  globalThis.fetch = originalFetch
  delete globalThis.window
  if (originalFlag === undefined) delete process.env[flag]
  else process.env[flag] = originalFlag
}
