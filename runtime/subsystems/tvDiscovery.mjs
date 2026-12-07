import dgram from 'node:dgram'
import os from 'node:os'

/**
 * P7: the computer finds TVs and invites one to connect (networking.md D4a). Until now the TV picked a computer on its
 * own (UDP 9447 discover → beacon); this is the other direction, so the second-screen page can offer "search for TVs".
 *
 *   desktop → TV  {type:'polaris:tv-discover', v:1, hostFp, ts}                      broadcast, UDP 9448
 *   TV → desktop  {type:'polaris:tv-beacon', v:1, name, receiverFp, state, paired, connectedHostFp, ts}
 *   desktop → TV  {type:'polaris:tv-invite', v:1, wsBase, hostFp, hostName, ts}       unicast
 *   TV → desktop  {type:'polaris:tv-invite-result', v:1, ok, reason, ts}
 *
 * An invite grants nothing: the TV only starts the normal handshake with that computer (six-digit code, approval on
 * the computer). The TV accepts only a wsBase on the sender's own IP, asks on the remote before switching away from
 * a pinned computer, never drops a running stream for an invite, and rate-limits invites.
 */

export const TV_DISCOVERY_PORT = 9448
export const TV_DISCOVERY_VERSION = 1
const TV_STATES = new Set(['idle', 'connecting', 'pairing', 'waiting', 'streaming', 'prompt'])

function cleanText(v, max = 64) {
  // eslint-disable-next-line no-control-regex
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

const FP_RE = /^POLARIS-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/

export function buildTvDiscover({ hostFp = '', ts = Date.now() } = {}) {
  return { type: 'polaris:tv-discover', v: TV_DISCOVERY_VERSION, hostFp: String(hostFp || ''), ts }
}

/** Normalises a TV beacon; null for anything else. myFp is this computer's receiver-facing key fingerprint. */
export function parseTvBeacon(msg, address, myFp = '') {
  if (!msg || typeof msg !== 'object' || msg.type !== 'polaris:tv-beacon') return null
  const receiverFp = FP_RE.test(String(msg.receiverFp || '')) ? String(msg.receiverFp) : ''
  const connectedHostFp = FP_RE.test(String(msg.connectedHostFp || '')) ? String(msg.connectedHostFp) : ''
  const state = TV_STATES.has(msg.state) ? msg.state : 'idle'
  return {
    address: String(address || ''),
    name: cleanText(msg.name) || '电视',
    receiverFp,
    state,
    paired: msg.paired === true,
    connectedToMe: Boolean(myFp && connectedHostFp && connectedHostFp === myFp),
    connectedElsewhere: Boolean(connectedHostFp && connectedHostFp !== myFp && (state === 'streaming' || state === 'waiting')),
  }
}

export function buildTvInvite({ wsBase, hostFp = '', hostName = '', ts = Date.now() }) {
  return { type: 'polaris:tv-invite', v: TV_DISCOVERY_VERSION, wsBase: String(wsBase), hostFp: String(hostFp || ''), hostName: cleanText(hostName), ts }
}

function ipv4ToInt(ip) {
  const p = String(ip).split('.').map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]
}

/**
 * The local address the TV can reach us on: the IPv4 of the interface whose subnet contains the TV, else the first
 * private one. interfaces is os.networkInterfaces() (injectable for tests).
 */
export function pickLanIpFor(tvAddress, interfaces = os.networkInterfaces()) {
  const tv = ipv4ToInt(tvAddress)
  let fallback = ''
  for (const list of Object.values(interfaces || {})) {
    for (const ni of list || []) {
      if (!ni || ni.internal || (ni.family !== 'IPv4' && ni.family !== 4)) continue
      const ip = ipv4ToInt(ni.address)
      const mask = ipv4ToInt(ni.netmask || '255.255.255.0')
      if (ip === null || mask === null) continue
      if (!fallback) fallback = ni.address
      if (tv !== null && ((ip & mask) >>> 0) === ((tv & mask) >>> 0)) return ni.address
    }
  }
  return fallback
}

/** Broadcast targets: every IPv4 interface's broadcast address plus 255.255.255.255. */
export function broadcastTargets(interfaces = os.networkInterfaces()) {
  const out = new Set(['255.255.255.255'])
  for (const list of Object.values(interfaces || {})) {
    for (const ni of list || []) {
      if (!ni || ni.internal || (ni.family !== 'IPv4' && ni.family !== 4)) continue
      const ip = ipv4ToInt(ni.address)
      const mask = ipv4ToInt(ni.netmask || '')
      if (ip === null || mask === null) continue
      const b = ((ip & mask) | (~mask >>> 0)) >>> 0
      out.add([b >>> 24, (b >>> 16) & 255, (b >>> 8) & 255, b & 255].join('.'))
    }
  }
  return Array.from(out)
}

function openSocket() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4')
    sock.once('error', reject)
    sock.bind(0, () => {
      sock.removeListener('error', reject)
      try {
        sock.setBroadcast(true)
      } catch {
        // some interfaces refuse broadcast; unicast targets still work
      }
      resolve(sock)
    })
  })
}

/** Searches for TVs for timeoutMs; returns one entry per TV address. targets / port are injectable for tests. */
export async function searchTvs({ myFp = '', timeoutMs = 1500, targets = broadcastTargets(), port = TV_DISCOVERY_PORT } = {}) {
  const sock = await openSocket()
  const found = new Map()
  sock.on('message', (buf, rinfo) => {
    let msg
    try {
      msg = JSON.parse(buf.toString('utf8'))
    } catch {
      return
    }
    const tv = parseTvBeacon(msg, rinfo.address, myFp)
    if (tv) found.set(tv.address, tv)
  })
  sock.on('error', () => {})
  const payload = Buffer.from(JSON.stringify(buildTvDiscover({ hostFp: myFp })))
  const send = () => {
    for (const t of targets) sock.send(payload, port, t, () => {})
  }
  send()
  const resend = setTimeout(send, Math.min(500, timeoutMs / 2))
  await new Promise((r) => setTimeout(r, timeoutMs))
  clearTimeout(resend)
  sock.close()
  return Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name))
}

/** Sends one invite and waits for the TV's answer. */
export async function inviteTv({ address, wsBase, hostFp = '', hostName = '', timeoutMs = 2500, port = TV_DISCOVERY_PORT }) {
  if (ipv4ToInt(address) === null) return { ok: false, reason: 'bad-address' }
  const sock = await openSocket()
  try {
    const answer = new Promise((resolve) => {
      sock.on('message', (buf, rinfo) => {
        if (rinfo.address !== address) return
        let msg
        try {
          msg = JSON.parse(buf.toString('utf8'))
        } catch {
          return
        }
        if (msg?.type !== 'polaris:tv-invite-result') return
        resolve({ ok: msg.ok === true, reason: cleanText(msg.reason, 32) })
      })
      setTimeout(() => resolve({ ok: false, reason: 'no-answer' }), timeoutMs)
    })
    sock.on('error', () => {})
    sock.send(Buffer.from(JSON.stringify(buildTvInvite({ wsBase, hostFp, hostName }))), port, address, () => {})
    return await answer
  } finally {
    sock.close()
  }
}
