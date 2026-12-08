import crypto from 'node:crypto'
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import { DEFAULT_STUN_POOL } from '../../shared/endpoints.mjs'
import { selectOptimalRelays } from '../../shared/relayScheduler.mjs'

export const DEFAULT_PUBLIC_STUN_POOL = DEFAULT_STUN_POOL

function parseStunUrl(stunUrl) {
  const clean = String(stunUrl || '').trim().replace(/^stuns?:/i, '')
  const parts = clean.split(':')
  const host = (parts[0] || '').trim()
  const port = Number(parts[1] || 3478)
  return { host, port: Number.isInteger(port) && port > 0 ? port : 3478 }
}

/**
 * Sends a single RFC 5389 STUN Binding Request over UDP and measures round-trip latency.
 */
export async function probeSingleStun(entry, timeoutMs = 1800) {
  const { host, port } = parseStunUrl(entry?.url)
  if (!host) {
    return { ...entry, ok: false, rttMs: 9999, error: 'STUN 地址无效' }
  }
  const startedAt = Date.now()
  let resolvedIp = host
  try {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const lookup = await dns.lookup(host, { family: 4 })
      resolvedIp = lookup.address
    }
  } catch (err) {
    return { ...entry, ok: false, rttMs: 9999, error: err?.message || 'DNS 解析失败' }
  }

  return new Promise((resolve) => {
    let settled = false
    const sock = dgram.createSocket('udp4')
    const txnId = crypto.randomBytes(12)
    const pkt = Buffer.alloc(20)
    pkt.writeUInt16BE(0x0001, 0)
    pkt.writeUInt16BE(0, 2)
    pkt.writeUInt32BE(0x2112a442, 4)
    txnId.copy(pkt, 8)

    const done = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock.close()
      } catch {
        // ignore close error
      }
      resolve(result)
    }

    const timer = setTimeout(() => {
      done({ ...entry, ok: false, rttMs: 9999, resolvedIp, error: 'UDP 超时' })
    }, Math.max(400, Number(timeoutMs) || 1800))

    sock.on('error', (err) => {
      done({ ...entry, ok: false, rttMs: 9999, resolvedIp, error: err?.message || 'UDP 错误' })
    })

    sock.on('message', (msg) => {
      if (msg.length < 20) return
      const msgType = msg.readUInt16BE(0)
      const sameTxn = msg.subarray(8, 20).equals(txnId)
      if (msgType === 0x0101 && sameTxn) {
        done({
          ...entry,
          ok: true,
          rttMs: Math.max(1, Date.now() - startedAt),
          resolvedIp,
        })
      }
    })

    sock.send(pkt, port, resolvedIp, (err) => {
      if (err) {
        done({ ...entry, ok: false, rttMs: 9999, resolvedIp, error: err?.message || '发送失败' })
      }
    })
  })
}

export async function probeStunServers(pool = DEFAULT_PUBLIC_STUN_POOL, timeoutMs = 1800) {
  const list = Array.isArray(pool) && pool.length > 0 ? pool : DEFAULT_PUBLIC_STUN_POOL
  const raw = await Promise.all(list.map((entry) => probeSingleStun(entry, timeoutMs)))
  raw.sort((a, b) => (a.ok === b.ok ? a.rttMs - b.rttMs : a.ok ? -1 : 1))
  let picked = 0
  const servers = raw.map((item) => {
    const selected = Boolean(item.ok && picked < 4)
    if (selected) picked += 1
    return { ...item, selected }
  })
  return {
    ok: true,
    servers,
    recommendedUrls: servers.filter((s) => s.selected).map((s) => s.url),
  }
}

/**
 * Mirrors UURemote UUYCPingTool / UUYCSinglePingTool:
 * probes LAN, Aliyun ECS, and Cloudflare Edge signaling nodes in parallel.
 */
export function wsToHealthUrl(wsUrl) {
  try {
    const u = new URL(wsUrl)
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
    u.pathname = '/health'
    u.search = ''
    return u.toString()
  } catch {
    return ''
  }
}

export async function probeSingleNode(node) {
  const healthUrl = wsToHealthUrl(node.url)
  if (!healthUrl) {
    return { ...node, ok: false, rttMs: 9999, error: 'URL 无效' }
  }
  const started = Date.now()
  try {
    const headers = {}
    if (node.authToken) {
      headers.Authorization = `Bearer ${node.authToken}`
    }
    if (node.accountToken) {
      headers['X-Account-Token'] = node.accountToken
    }
    const res = await fetch(healthUrl, {
      headers,
      signal: AbortSignal.timeout(3500),
    })
    const rttMs = Math.max(1, Date.now() - started)
    if (!res.ok) {
      return { ...node, ok: false, rttMs, error: `HTTP ${res.status}` }
    }
    const body = await res.json().catch(() => ({}))
    return {
      ...node,
      ok: Boolean(body.ok !== false),
      rttMs,
      clients: body.clients ?? 0,
      edge: body.edge || body.service || node.kind,
      error: '',
    }
  } catch (err) {
    return {
      ...node,
      ok: false,
      rttMs: 9999,
      error: err?.message || '连接超时',
    }
  }
}

export async function probeBackboneNodes(nodes = []) {
  const list = Array.isArray(nodes) ? nodes : []
  const results = await Promise.all(list.map(probeSingleNode))
  results.sort((a, b) => (a.ok === b.ok ? a.rttMs - b.rttMs : a.ok ? -1 : 1))
  return results
}

export async function probeRelayCluster(nodes = [], options = {}) {
  const { probeFn = probeSingleNode, ...scheduleOpts } = options
  const list = Array.isArray(nodes) ? nodes : []
  const probed = await Promise.all(list.map((node) => probeFn(node)))
  const selection = selectOptimalRelays(probed, scheduleOpts)
  return {
    ok: true,
    ranked: selection.ranked,
    recommended: selection.selected,
    switched: selection.switched,
  }
}
