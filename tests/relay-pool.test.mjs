import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelayPoolService } from '../server/modules/relayPoolService.mjs'
import {
  isAllowedCandidateLine,
  isAllowedIceCandidate,
  isUnreachableCandidateAddress,
  parseCandidateLine,
  scrubSdpCandidates,
} from '../shared/iceCandidateFilter.mjs'
import { parseCustomRelayImportJson, toRtcIceServers } from '../shared/customRelayParser.mjs'
import { parsePort, parseTurnUrl, withTurnTlsUrls } from '../shared/turnUrls.mjs'
import { selectMediaPath } from '../shared/pathSelector.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function testRelayPoolAndCfCache() {
  let cfFetchCalls = 0
  const mockFetch = async () => {
    cfFetchCalls += 1
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          iceServers: {
            urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
            username: 'cf-user-123',
            credential: 'cf-cred-abc',
          },
        }
      },
    }
  }

  const pool = createRelayPoolService(
    {
      EASYREMOTE_CF_TURN_TOKEN_ID: 'cf-key-id',
      EASYREMOTE_CF_TURN_API_TOKEN: 'cf-api-tok',
      EASYREMOTE_TURN_URL: 'turn:198.51.100.2:3478',
      EASYREMOTE_TURN_SECRET: 'aliyun-secret',
      EASYREMOTE_CN2_TURN_URL: 'turn:198.51.100.10:3478',
      EASYREMOTE_CN2_TURN_SECRET: 'cn2-secret',
      EASYREMOTE_EXTRA_RELAYS_JSON: JSON.stringify([
        { id: 'relay-sg', name: 'Singapore', region: 'SG', urls: 'turn:203.0.113.9:3478', secret: 'sg-sec' },
      ]),
      EASYREMOTE_RELAY_BITRATE_KBPS: '3500',
      EASYREMOTE_RELAY_PREFER_HEVC: '1',
    },
    { fetchImpl: mockFetch }
  )

  assert.equal(pool.hasAnyTurn(), true)
  const first = await pool.resolveIceCredentials({ userId: 'u_1' })
  assert.equal(first.ok, true)
  assert.equal(first.turnEnabled, true)
  assert.equal(first.stunFallbackOnly, false)
  assert.equal(first.relayBitrateCapKbps, 3500)
  assert.equal(first.relayPreferHevc, true)
  assert.equal(first.relayNodes.length, 4)
  assert.equal(cfFetchCalls, 1)

  // Second call within TTL must hit CF cache
  const second = await pool.resolveIceCredentials({ userId: 'u_2' })
  assert.equal(second.relayNodes.length, 4)
  assert.equal(cfFetchCalls, 1)

  // Graceful fallback if Cloudflare TURN API fails
  const brokenCfPool = createRelayPoolService(
    {
      EASYREMOTE_CF_TURN_TOKEN_ID: 'cf-key-id',
      EASYREMOTE_CF_TURN_API_TOKEN: 'cf-api-tok',
      EASYREMOTE_TURN_URL: 'turn:198.51.100.2:3478',
      EASYREMOTE_TURN_SECRET: 'aliyun-secret',
    },
    {
      fetchImpl: async () => {
        throw new Error('network down')
      },
    }
  )
  const fallbackRes = await brokenCfPool.resolveIceCredentials({ userId: 'u_3' })
  assert.equal(fallbackRes.ok, true)
  assert.equal(fallbackRes.turnEnabled, true)
  assert.equal(fallbackRes.relayNodes.length, 1)

  console.log('[PASS] Relay 1. Multi-node TURN pool, Cloudflare Realtime cache & graceful fallback')
}

function testIceCandidateDualStackAndMeshFilter() {
  const wanHostIpv6Global = 'candidate:1 1 udp 2122260223 240e:390:1234:5678::10 54321 typ host'
  const wanHostIpv6LinkLocal = 'candidate:2 1 udp 2122260223 fe80::1ff:fe23:4567:890a 54322 typ host'
  const wanHostIpv6Loopback = 'candidate:3 1 udp 2122260223 ::1 54323 typ host'
  const wanHostIpv6Ula = 'candidate:4 1 udp 2122260223 fd12:3456:789a::1 54324 typ host'
  const wanHostTailscale = 'candidate:5 1 udp 2122260223 100.100.42.8 41641 typ host'
  const wanHostFakeIp = 'candidate:6 1 udp 2122260223 198.18.0.2 54325 typ host'
  const wanHostLinkLocalV4 = 'candidate:7 1 udp 2122260223 169.254.12.34 54326 typ host'
  const wanHostPublicV4 = 'candidate:8 1 udp 1686052607 120.24.55.66 60000 typ srflx'

  // WAN mode: global IPv6, Tailscale/EasyTier CGNAT (100.64/10), and public IPv4 allowed
  assert.equal(isAllowedCandidateLine(wanHostIpv6Global, false), true)
  assert.equal(isAllowedCandidateLine(wanHostTailscale, false), true)
  assert.equal(isAllowedCandidateLine(wanHostPublicV4, false), true)

  // Always blocked: Fake-IP, link-local v4/v6, ::1, ULA
  assert.equal(isAllowedCandidateLine(wanHostFakeIp, false), false)
  assert.equal(isAllowedCandidateLine(wanHostLinkLocalV4, false), false)
  assert.equal(isAllowedCandidateLine(wanHostIpv6LinkLocal, false), false)
  assert.equal(isAllowedCandidateLine(wanHostIpv6Loopback, false), false)
  assert.equal(isAllowedCandidateLine(wanHostIpv6Ula, false), false)

  // LAN-only mode keeps private v4 host and filters external candidates
  assert.equal(isAllowedCandidateLine('candidate:9 1 udp 2122260223 192.168.1.88 55555 typ host', true), true)
  assert.equal(isAllowedCandidateLine(wanHostPublicV4, true), false)
  assert.equal(isAllowedCandidateLine('candidate:10 1 udp 2122260223 10.12.0.7 55556 typ host', true), true)
  assert.equal(isAllowedCandidateLine('candidate:11 1 udp 2122260223 172.20.1.9 55557 typ host', true), true)
  assert.equal(isAllowedCandidateLine(wanHostIpv6Global, true), false)
  assert.equal(isAllowedCandidateLine(wanHostTailscale, true), false)
  assert.equal(isAllowedCandidateLine(wanHostFakeIp, true), false)

  console.log('[PASS] Relay 2. Dual-stack IPv6 & mesh CGNAT P2P allowed while Fake-IP/link-local blocked')
}

await testRelayPoolAndCfCache()
function testFakeIpHostCandidateDroppedInEveryMode() {
  // A TUN proxy's own interface (utun / wintun) sits in 198.18.0.0/15; the peer can never reach it.
  const tunHost = 'candidate:12 1 udp 2122260223 198.18.0.1 50000 typ host'
  const tunHostTcp = 'candidate:13 1 tcp 1518280447 198.19.255.254 9 typ host tcptype active'
  const notFakeIp = 'candidate:14 1 udp 2122260223 198.20.0.1 50001 typ host'
  const fakeIpRaddrOnly = 'candidate:15 1 udp 1686052607 120.24.55.66 60000 typ srflx raddr 198.18.0.1 rport 50000'

  assert.deepEqual(parseCandidateLine(`a=${tunHost}`), { ip: '198.18.0.1', type: 'host' })
  assert.equal(parseCandidateLine('candidate:1 1 udp'), null)
  for (const ip of ['198.18.0.1', '198.18.255.255', '198.19.0.1', '169.254.1.1']) {
    assert.equal(isUnreachableCandidateAddress(ip), true, ip)
  }
  for (const ip of ['198.17.255.255', '198.20.0.0', '192.168.1.2', '240e::1']) {
    assert.equal(isUnreachableCandidateAddress(ip), false, ip)
  }

  // Dropped whether the session is LAN-only (zero-UDP LAN) or WAN (normal), UDP or TCP.
  for (const lanOnly of [false, true]) {
    assert.equal(isAllowedCandidateLine(tunHost, lanOnly), false)
    assert.equal(isAllowedCandidateLine(`a=${tunHost}`, lanOnly), false)
    assert.equal(isAllowedCandidateLine(tunHostTcp, lanOnly), false)
    assert.equal(isAllowedIceCandidate({ candidate: tunHost }, lanOnly), false)
  }
  assert.equal(isAllowedCandidateLine(notFakeIp, false), true)
  // Only the connection address counts: a public srflx whose base was the TUN address is still usable.
  assert.equal(isAllowedCandidateLine(fakeIpRaddrOnly, false), true)
  // End-of-candidates markers pass through.
  assert.equal(isAllowedIceCandidate({ candidate: '' }), true)
  assert.equal(isAllowedIceCandidate(null), true)

  const sdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    `a=${tunHost}`,
    'a=candidate:16 1 udp 2122260223 192.168.1.20 50002 typ host',
    `a=${tunHostTcp}`,
    'a=end-of-candidates',
  ].join('\n')
  const scrubbed = scrubSdpCandidates(sdp)
  assert.equal(scrubbed.includes('198.18.0.1'), false)
  assert.equal(scrubbed.includes('198.19.255.254'), false)
  assert.equal(scrubbed.includes('192.168.1.20'), true)
  assert.equal(scrubbed.includes('a=end-of-candidates'), true)
  assert.equal(scrubbed.split('\r\n')[0], 'v=0')
  assert.equal(scrubSdpCandidates(undefined), undefined)

  console.log('[PASS] Relay 2b. TUN proxy Fake-IP (198.18/15) host candidates dropped in normal and zero-UDP modes')
}

testIceCandidateDualStackAndMeshFilter()
testFakeIpHostCandidateDroppedInEveryMode()

async function testCustomRelayImportAndEncryptedStorage() {
  const cfJson = JSON.stringify({
    iceServers: {
      urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
      username: 'cf-user',
      credential: 'super-secret-cf-turn-cred',
    },
  })
  const parsedCf = parseCustomRelayImportJson(cfJson)
  assert.equal(parsedCf.ok, true)
  assert.equal(parsedCf.items.length, 1)
  assert.equal(parsedCf.items[0].urls.length, 2)

  const meteredJson = JSON.stringify([
    { urls: 'stun:stun.relay.metered.ca:80' },
    { urls: 'turn:global.relay.metered.ca:80', username: 'm-user', credential: 'm-secret' },
  ])
  const parsedMetered = parseCustomRelayImportJson(meteredJson)
  assert.equal(parsedMetered.ok, true)
  assert.equal(parsedMetered.items.length, 2)

  assert.equal(parseCustomRelayImportJson('{bad json').ok, false)
  assert.equal(parseCustomRelayImportJson('{"urls":"https://not-turn.example.com"}').ok, false)

  const rtcServers = toRtcIceServers([
    parsedCf.items[0],
    { ...parsedMetered.items[1], enabled: false },
  ])
  assert.equal(rtcServers.length, 1)
  assert.equal(rtcServers[0].credential, 'super-secret-cf-turn-cred')

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-custom-relay-'))
  const prevHome = process.env.EASYREMOTE_HOME
  process.env.EASYREMOTE_HOME = tmpHome
  try {
    const { saveConfig, loadConfig } = await import(`../shared/configStore.mjs?relaytest=${Date.now()}`)
    saveConfig({ customRelayServers: parsedCf.items })
    const rawConfig = fs.readFileSync(path.join(tmpHome, 'config.json'), 'utf8')
    assert.equal(rawConfig.includes('super-secret-cf-turn-cred'), false, 'TURN credential must NOT be stored plaintext in config.json')
    const loaded = loadConfig()
    assert.equal(loaded.customRelayServers?.[0]?.credential, 'super-secret-cf-turn-cred')
  } finally {
    if (prevHome === undefined) delete process.env.EASYREMOTE_HOME
    else process.env.EASYREMOTE_HOME = prevHome
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }

  console.log('[PASS] Relay 3. Custom third-party relay JSON import & encrypted credential persistence')
}

await testCustomRelayImportAndEncryptedStorage()

async function testDecoupledCommercialExtensionHook() {
  const { loadCommercialExtension } = await import('../server/modules/commercialExtension.mjs')

  // Missing private module -> community mode (no crash, no broken imports, 501 auth adapter)
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-community-test-'))
  try {
    let sentStatus = 0
    let sentBody = null
    const community = await loadCommercialExtension({
      rootDir: emptyDir,
      authDeps: {
        sendHttpJson: (_res, status, payload) => {
          sentStatus = status
          sentBody = payload
        },
      },
    })
    assert.equal(community.enabled, false)
    assert.equal(community.edition, 'community')
    assert.equal(community.authEnabled, false)
    assert.equal(await community.handleHttpRoutes({}, {}, '/api/v1/commercial/status'), false)
    assert.equal(await community.authService.handleAuthHttpRoutes({}, {}, '/api/v1/auth/login'), true)
    assert.equal(sentStatus, 501)
    assert.equal(sentBody?.code, 'COMMUNITY_EDITION')

    // Explicit commercial edition must fail loudly when private module is absent
    await assert.rejects(
      () =>
        loadCommercialExtension({
          rootDir: emptyDir,
          edition: 'commercial',
          authDeps: { sendHttpJson: () => {} },
        }),
      /Commercial edition requested/
    )
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true })
  }

  // Private directory present in local workspace -> commercial mode loads dynamically with authService
  if (fs.existsSync(path.join(ROOT, 'private'))) {
    const authDeps = {
      peersByClientId: new Map(),
      authToken: 'test',
      sendJson: () => {},
      sendHttpJson: () => {},
      readBodyJson: async () => ({}),
      onPeersUpdated: () => {},
    }
    const commercial = await loadCommercialExtension({
      rootDir: ROOT,
      authDeps,
    })
    assert.equal(commercial.enabled, true)
    assert.equal(commercial.edition, 'commercial')
    assert.equal(commercial.authEnabled, true)

    // Explicit community edition must ignore private/commercial even when present locally
    const forcedCommunity = await loadCommercialExtension({
      rootDir: ROOT,
      edition: 'community',
      authDeps,
    })
    assert.equal(forcedCommunity.enabled, false)
    assert.equal(forcedCommunity.edition, 'community')
    assert.equal(forcedCommunity.authEnabled, false)
  } else {
    console.log('[SKIP] Relay 4b. Commercial extension loading (private/commercial/index.mjs): private/ is not present (open-source snapshot)')
  }

  console.log('[PASS] Relay 4. Decoupled commercial extension fallback (community vs private)')
}

async function testTurnOverTlsUrls() {
  assert.deepEqual(parseTurnUrl('turn:198.51.100.2:3478?transport=udp'), {
    scheme: 'turn',
    host: '198.51.100.2',
    port: 3478,
    query: '?transport=udp',
  })
  assert.deepEqual(parseTurnUrl('turns:[2001:db8::1]:5349'), { scheme: 'turns', host: '[2001:db8::1]', port: 5349, query: '' })
  assert.equal(parseTurnUrl('stun:stun.example.com:3478'), null)
  assert.equal(parsePort('5349'), 5349)
  for (const bad of ['', '0', '65536', 'abc', '53.4', null, undefined]) assert.equal(parsePort(bad), null, String(bad))

  // No TLS port: unchanged.
  assert.deepEqual(withTurnTlsUrls('turn:turn.example.com:3478'), ['turn:turn.example.com:3478'])
  assert.deepEqual(withTurnTlsUrls(['turn:a.example.com:3478'], { tlsPort: '' }), ['turn:a.example.com:3478'])
  assert.deepEqual(withTurnTlsUrls(['turn:a.example.com:3478'], { tlsPort: 'nope' }), ['turn:a.example.com:3478'])

  // TLS port: TCP and TLS variants appended, original first.
  assert.deepEqual(withTurnTlsUrls('turn:turn.example.com:3478?transport=udp', { tlsPort: 5349 }), [
    'turn:turn.example.com:3478?transport=udp',
    'turn:turn.example.com:3478?transport=tcp',
    'turns:turn.example.com:5349?transport=tcp',
  ])
  // Bare IP + certificate host name; no duplicates when the operator already lists a variant.
  assert.deepEqual(
    withTurnTlsUrls(['turn:198.51.100.2:3478', 'turn:198.51.100.2:3478?transport=tcp'], {
      tlsPort: '443',
      tlsHost: 'turn.example.com',
    }),
    ['turn:198.51.100.2:3478', 'turn:198.51.100.2:3478?transport=tcp', 'turns:turn.example.com:443?transport=tcp']
  )
  // turns: URLs are left alone.
  assert.deepEqual(withTurnTlsUrls('turns:t.example.com:5349', { tlsPort: 5349 }), ['turns:t.example.com:5349'])

  const noFetch = async () => ({ ok: false, status: 500, async json() { return null } })
  const urlsOf = (res, idPrefix) =>
    res.iceServers
      .filter((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => u.startsWith(idPrefix)))
      .flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]))

  // Server pool without a TLS port: same URLs as before.
  const plain = createRelayPoolService(
    { EASYREMOTE_TURN_URL: 'turn:198.51.100.2:3478', EASYREMOTE_TURN_SECRET: 's' },
    { fetchImpl: noFetch }
  )
  const plainRes = await plain.resolveIceCredentials({ userId: 'u1' })
  assert.deepEqual(urlsOf(plainRes, 'turn'), ['turn:198.51.100.2:3478'])
  const plainPlan = selectMediaPath({ udpPolicy: 'zero-udp', cloudIceServers: plainRes.iceServers })
  assert.equal(plainPlan.reason, 'zero_udp_no_tls_relay')

  // With TLS ports (primary, CN2 and an extra relay): TCP/TLS variants are served, credentials shared per node.
  const tls = createRelayPoolService(
    {
      EASYREMOTE_TURN_URL: 'turn:198.51.100.2:3478',
      EASYREMOTE_TURN_SECRET: 's',
      EASYREMOTE_TURN_TLS_PORT: '5349',
      EASYREMOTE_TURN_TLS_HOST: 'turn.example.com',
      EASYREMOTE_CN2_TURN_URL: 'turn:cn2.example.com:3478',
      EASYREMOTE_CN2_TURN_SECRET: 's2',
      EASYREMOTE_CN2_TURN_TLS_PORT: '443',
      EASYREMOTE_EXTRA_RELAYS_JSON: JSON.stringify([
        { id: 'relay-sg', urls: 'turn:203.0.113.9:3478', secret: 'sg', tlsPort: 5349, tlsHost: 'sg.example.com' },
      ]),
    },
    { fetchImpl: noFetch }
  )
  const tlsRes = await tls.resolveIceCredentials({ userId: 'u1' })
  const allUrls = urlsOf(tlsRes, 'turn')
  for (const u of [
    'turn:198.51.100.2:3478',
    'turn:198.51.100.2:3478?transport=tcp',
    'turns:turn.example.com:5349?transport=tcp',
    'turn:cn2.example.com:3478?transport=tcp',
    'turns:cn2.example.com:443?transport=tcp',
    'turns:sg.example.com:5349?transport=tcp',
  ]) {
    assert.ok(allUrls.includes(u), u)
  }
  const primary = tlsRes.iceServers.find((s) => Array.isArray(s.urls) && s.urls.includes('turn:198.51.100.2:3478'))
  assert.ok(primary?.username && primary?.credential)
  // Ranking label follows the configured URL, not the added fallbacks.
  assert.equal(tlsRes.relayNodes.find((n) => n.id === 'relay-primary').protocol, 'udp')
  // A zero-UDP cross-network session now relays over TURN TCP/TLS instead of dropping to the WS tunnel.
  const tlsPlan = selectMediaPath({ udpPolicy: 'zero-udp', cloudIceServers: tlsRes.iceServers })
  assert.equal(tlsPlan.reason, 'zero_udp_turn_tls')
  assert.equal(tlsPlan.iceTransportPolicy, 'relay')
  const planUrls = tlsPlan.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]))
  assert.ok(planUrls.length > 0)
  assert.ok(planUrls.every((u) => /^turns:/.test(u) || /transport=tcp/.test(u)), planUrls.join(' '))

  console.log('[PASS] Relay 5. TURN over TLS/TCP served when a TLS port is configured, unchanged otherwise')
}

await testDecoupledCommercialExtensionHook()
await testTurnOverTlsUrls()
