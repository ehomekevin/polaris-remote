import assert from 'node:assert/strict'
import {
  isLanSignalingUrl,
  needsTurnCredentials,
  resolveUdpPolicy,
  selectMediaPath,
} from '../shared/pathSelector.mjs'
import {
  detectUdpPolicy,
  parseBsdNetstatRoutes,
  parseLinuxIpRoutes,
  parseWindowsRoutePrint,
} from '../shared/udpPolicy.mjs'

const STUN = [{ urls: 'stun:stun.example.com:3478' }]
const CLOUD = [
  {
    urls: ['turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com:3478?transport=tcp', 'turns:turn.example.com:5349'],
    username: 'u',
    credential: 'c',
  },
]
const UDP_ONLY = [{ urls: 'turn:turn.example.com:3478?transport=udp', username: 'u', credential: 'c' }]
const allUrls = (plan) => plan.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]))

function testResolveUdpPolicy() {
  assert.deepEqual(resolveUdpPolicy({ detected: 'zero-udp', override: 'normal' }), { udpPolicy: 'normal', reason: 'user_override' })
  assert.deepEqual(resolveUdpPolicy({ detected: 'normal', override: 'zero-udp' }), { udpPolicy: 'zero-udp', reason: 'user_override' })
  assert.equal(resolveUdpPolicy({ detected: 'zero-udp' }).udpPolicy, 'zero-udp')
  assert.equal(resolveUdpPolicy({ detected: 'normal', lanSignaled: true }).udpPolicy, 'normal')
  // Uncertain: only LAN-scoped sessions are protected (pre-P3 behaviour), cloud sessions keep P2P.
  assert.deepEqual(resolveUdpPolicy({ detected: 'uncertain', lanSignaled: true }), { udpPolicy: 'zero-udp', reason: 'uncertain' })
  assert.deepEqual(resolveUdpPolicy({ detected: 'uncertain', lanSignaled: false }), { udpPolicy: 'normal', reason: 'uncertain' })
  assert.equal(resolveUdpPolicy().udpPolicy, 'normal')
  console.log('[PASS] Path 1. resolveUdpPolicy: override > detection > uncertain(LAN only)')
}

function testSelectMediaPath() {
  // Zero-UDP LAN session: private host candidates only, no servers (exactly today's LAN path).
  let p = selectMediaPath({ udpPolicy: 'zero-udp', lanSignaled: true, stunServers: STUN, cloudIceServers: CLOUD })
  assert.equal(p.lanHostOnly, true)
  assert.deepEqual(p.iceServers, [])
  assert.equal(p.initialPath, 'p2p-lan')

  // Zero-UDP cloud session: TURN over TLS/TCP only, relay policy, no STUN, never a UDP URL.
  p = selectMediaPath({ udpPolicy: 'zero-udp', stunServers: STUN, cloudIceServers: CLOUD })
  assert.equal(p.iceTransportPolicy, 'relay')
  assert.equal(p.forceRelay, true)
  assert.equal(p.fallbackToWsRelay, true)
  assert.deepEqual(allUrls(p).sort(), ['turn:turn.example.com:3478?transport=tcp', 'turns:turn.example.com:5349'])
  assert.equal(p.iceServers[0].username, 'u')

  // Zero-UDP with UDP-only TURN: no safe WebRTC path, straight to WS relay.
  p = selectMediaPath({ udpPolicy: 'zero-udp', stunServers: STUN, cloudIceServers: UDP_ONLY })
  assert.equal(p.skipWebRtc, true)
  assert.equal(p.initialPath, 'relay-tcp')
  p = selectMediaPath({ udpPolicy: 'zero-udp', relayPolicy: 'no-relay', cloudIceServers: CLOUD })
  assert.equal(p.lanHostOnly, true)
  assert.equal(p.skipWebRtc, false)

  // Zero-UDP LAN + force: relay even on LAN, still UDP-free.
  p = selectMediaPath({ udpPolicy: 'zero-udp', relayPolicy: 'force', lanSignaled: true, cloudIceServers: CLOUD })
  assert.equal(p.iceTransportPolicy, 'relay')
  assert.ok(allUrls(p).every((u) => !/transport=udp/.test(u)))

  // Normal LAN session with TURN available: D3 — TURN is no longer switched off because the hub is LAN.
  p = selectMediaPath({ udpPolicy: 'normal', lanSignaled: true, stunServers: STUN, cloudIceServers: CLOUD })
  assert.equal(p.lanHostOnly, false)
  assert.equal(p.iceTransportPolicy, 'all')
  assert.equal(p.initialPath, 'p2p-lan')
  assert.ok(allUrls(p).includes('stun:stun.example.com:3478'))
  assert.ok(allUrls(p).includes('turns:turn.example.com:5349'))

  // Normal LAN session offline: unchanged LAN-only behaviour.
  p = selectMediaPath({ udpPolicy: 'normal', lanSignaled: true, stunServers: STUN })
  assert.equal(p.lanHostOnly, true)
  assert.deepEqual(p.iceServers, [])

  // Normal cloud session: STUN + TURN in parallel, P2P first.
  p = selectMediaPath({ udpPolicy: 'normal', stunServers: STUN, cloudIceServers: CLOUD })
  assert.equal(p.reason, 'normal_with_relay')
  assert.equal(p.forceRelay, false)
  assert.equal(allUrls(p).length, 4)
  p = selectMediaPath({ udpPolicy: 'normal', stunServers: STUN })
  assert.equal(p.reason, 'normal_stun_only')

  // Force relay keeps policy 'all' (old peers without TURN must not deadlock).
  p = selectMediaPath({ udpPolicy: 'normal', relayPolicy: 'force', stunServers: STUN, cloudIceServers: CLOUD })
  assert.equal(p.forceRelay, true)
  assert.equal(p.iceTransportPolicy, 'all')
  p = selectMediaPath({ udpPolicy: 'normal', relayPolicy: 'force', stunServers: STUN })
  assert.equal(p.skipWebRtc, true)

  // no-relay never carries TURN.
  p = selectMediaPath({ udpPolicy: 'normal', relayPolicy: 'no-relay', stunServers: STUN, cloudIceServers: CLOUD })
  assert.deepEqual(allUrls(p), ['stun:stun.example.com:3478'])

  // Custom relays go first by default and duplicates collapse.
  const custom = [{ urls: 'turns:mine.example.com:443', username: 'x', credential: 'y' }]
  p = selectMediaPath({ udpPolicy: 'normal', cloudIceServers: [...CLOUD, ...CLOUD], customIceServers: custom })
  assert.equal(allUrls(p)[0], 'turns:mine.example.com:443')
  assert.equal(p.iceServers.length, 2)
  p = selectMediaPath({ udpPolicy: 'normal', cloudIceServers: CLOUD, customIceServers: custom, preferCustomFirst: false })
  assert.equal(allUrls(p).at(-1), 'turns:mine.example.com:443')

  assert.equal(needsTurnCredentials({ udpPolicy: 'normal', lanSignaled: true }), true)
  assert.equal(needsTurnCredentials({ udpPolicy: 'zero-udp', lanSignaled: true }), false)
  assert.equal(needsTurnCredentials({ udpPolicy: 'zero-udp', lanSignaled: true, relayPolicy: 'force' }), true)
  assert.equal(needsTurnCredentials({ udpPolicy: 'normal', relayPolicy: 'no-relay' }), false)

  assert.equal(isLanSignalingUrl('ws://192.168.1.5:9446/ws'), true)
  assert.equal(isLanSignalingUrl('ws://127.0.0.1:9446/ws'), true)
  assert.equal(isLanSignalingUrl('ws://172.20.0.1/ws'), true)
  assert.equal(isLanSignalingUrl('ws://172.40.0.1/ws'), false)
  assert.equal(isLanSignalingUrl('wss://hub.example.com/ws'), false)
  console.log('[PASS] Path 2. selectMediaPath matrix (zero-UDP / LAN / force / no-relay / custom order)')
}

function testDetectUdpPolicy() {
  const v4 = (address) => [{ address, family: 'IPv4', internal: false }]
  const base = { lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], en0: v4('192.168.1.10') }

  // Fake-IP address anywhere wins, even when the route table can't be read.
  assert.equal(detectUdpPolicy({ interfaces: { ...base, utun5: v4('198.18.0.1') }, routeIfaces: null }).detected, 'zero-udp')
  assert.equal(detectUdpPolicy({ interfaces: { ...base, utun5: v4('198.19.255.1') }, routeIfaces: ['en0'] }).detected, 'zero-udp')
  // utun0-3 with no default route are normal on every Mac.
  assert.equal(detectUdpPolicy({ interfaces: { ...base, utun0: [], utun3: [] }, routeIfaces: ['en0'] }).detected, 'normal')
  assert.equal(detectUdpPolicy({ interfaces: base, routeIfaces: null }).detected, 'uncertain')
  // Proxy TUN by name or sing-box address.
  assert.equal(detectUdpPolicy({ interfaces: { ...base, Meta: v4('10.0.0.1') }, routeIfaces: ['Meta'] }).detected, 'zero-udp')
  assert.equal(detectUdpPolicy({ interfaces: { ...base, utun6: v4('172.19.0.1') }, routeIfaces: ['utun6', 'en0'] }).detected, 'zero-udp')
  // Tailscale exit node (CGNAT) carries UDP.
  assert.equal(detectUdpPolicy({ interfaces: { ...base, utun4: v4('100.101.102.103') }, routeIfaces: ['utun4'] }).detected, 'normal')
  // Unknown full-tunnel VPN: can't tell.
  const vpn = detectUdpPolicy({ interfaces: { ...base, utun4: v4('10.8.0.2') }, routeIfaces: ['utun4'] })
  assert.equal(vpn.detected, 'uncertain')
  assert.equal(vpn.iface, 'utun4')

  const bsd = [
    'Routing tables', '', 'Internet:',
    'Destination        Gateway            Flags               Netif Expire',
    'default            192.0.2.1          UGScg                 en1',
    '0/1                198.18.0.1         UGSc                utun5',
    '128.0/1            198.18.0.1         UGSc                utun5',
    '127                127.0.0.1          UCS                   lo0',
  ].join('\n')
  assert.deepEqual(parseBsdNetstatRoutes(bsd), ['en1', 'utun5'])

  const linux = 'default via 192.168.1.1 dev eth0 proto dhcp metric 100\n0.0.0.0/1 dev tun0 scope link\n192.168.1.0/24 dev eth0 proto kernel'
  assert.deepEqual(parseLinuxIpRoutes(linux), ['eth0', 'tun0'])

  const win = [
    'IPv4 Route Table',
    'Active Routes:',
    'Network Destination        Netmask          Gateway       Interface  Metric',
    '          0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.20     35',
    '          0.0.0.0          0.0.0.0      198.18.0.2      198.18.0.1      0',
    '        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331',
  ].join('\r\n')
  const winIfaces = { Ethernet: v4('192.168.1.20'), wintun: v4('198.18.0.1') }
  assert.deepEqual(parseWindowsRoutePrint(win, winIfaces), ['wintun'])
  console.log('[PASS] Path 3. detectUdpPolicy signals and route-table parsers (macOS / Linux / Windows)')
}

testResolveUdpPolicy()
testSelectMediaPath()
testDetectUdpPolicy()
