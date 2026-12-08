/**
 * NAS identification from what a LAN sweep saw on one host: open ports, the HTTP(S) answers on its web ports and,
 * when known, its MAC. Pure and table-driven so every rule can be checked against canned fixtures. The scores are
 * heuristics: firmware versions differ, so a match is a hint for the UI, never a security decision.
 * See docs/architecture/networking.md ("NAS control").
 */

/** Ports a sweep probes on every host first; a host with none of them open is skipped. */
export const NAS_MARKER_PORTS = [445, 5000, 5001, 8080, 80, 443, 5666]

/** Every port a host with a marker open is probed on. Fixed list: the controller cannot ask for others. */
export const NAS_PROFILE_PORTS = [
  22, 80, 139, 443, 445, 548, 2049, 5000, 5001, 5005, 5006, 5666, 5667, 8000, 8080, 8443, 9443,
]

/** Hard cap on ports per host, whatever a caller passes. */
export const MAX_PROFILE_PORTS = 32

const TLS_PORTS = new Set([443, 5001, 5006, 5667, 8443, 9443])
const WEB_PORTS = new Set([80, 443, 5000, 5001, 5666, 5667, 8000, 8080, 8443, 9443])

/** 'https' | 'http' | null: how a port is spoken to when it is probed as a web port. */
export function webSchemeForPort(port) {
  const p = Number(port)
  if (!WEB_PORTS.has(p)) return null
  return TLS_PORTS.has(p) ? 'https' : 'http'
}

const PORT_KINDS = {
  22: 'ssh',
  139: 'smb',
  445: 'smb',
  548: 'afp',
  2049: 'nfs',
  5005: 'webdav',
  5006: 'webdav',
}

/** Brand → web admin ports, most preferred first (TLS before plain HTTP). */
const ADMIN_PORTS = {
  synology: [5001, 5000, 443, 80],
  qnap: [443, 8080, 80],
  fnos: [5667, 5666, 443, 80],
  unraid: [443, 80],
  truenas: [443, 80],
  generic: [443, 8443, 9443, 5001, 5667, 80, 8080, 5000, 5666, 8000],
  other: [443, 8443, 9443, 80, 8080, 8000],
}

/** Synology 00:11:32 / 90:09:D0, QNAP 24:5E:BE / 00:08:9B (first three bytes, lower-case). */
const OUI_BRANDS = {
  '00:11:32': 'synology',
  '90:09:d0': 'synology',
  '24:5e:be': 'qnap',
  '00:08:9b': 'qnap',
}

/** Normalizes a MAC in any common spelling (0:11:32:…, 00-11-32-…) to 00:11:32:…; '' when invalid. */
export function normalizeMac(raw) {
  const parts = String(raw || '').trim().toLowerCase().split(/[:-]/)
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-f]{1,2}$/.test(p))) return ''
  const mac = parts.map((p) => p.padStart(2, '0')).join(':')
  if (mac === '00:00:00:00:00:00' || mac === 'ff:ff:ff:ff:ff:ff') return ''
  if (parseInt(parts[0], 16) & 1) return '' // multicast
  return mac
}

/**
 * Parses the neighbor table as printed by `arp -an` (macOS), `ip neigh` or /proc/net/arp (Linux) and `arp -a`
 * (Windows) into Map<ip, mac>. Incomplete and broadcast entries are skipped.
 */
export function parseArpTable(text) {
  const out = new Map()
  for (const line of String(text || '').split(/\r?\n/)) {
    const ip = line.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/)
    const mac = line.match(/\b([0-9a-fA-F]{1,2}(?:[:-][0-9a-fA-F]{1,2}){5})\b/)
    if (!ip || !mac) continue
    const norm = normalizeMac(mac[1])
    if (norm && !out.has(ip[1])) out.set(ip[1], norm)
  }
  return out
}

function textOf(http) {
  const headers = http?.headers || {}
  const location = String(headers.location || '')
  const body = String(http?.body || '')
  const titleMatch = body.match(/<title[^>]*>([^<]{1,160})<\/title>/i)
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : ''
  return {
    title,
    titleLower: title.toLowerCase(),
    bodyLower: body.toLowerCase(),
    location: location.toLowerCase(),
    server: String(headers.server || '').toLowerCase(),
  }
}

/** Scored rules per brand: each returns points and an evidence label when it matches. */
const RULES = {
  synology: [
    (t) => /synology|diskstation|\bdsm\b/.test(t.titleLower) && [3, 'title'],
    (t) => (t.bodyLower.includes('webman/') || t.bodyLower.includes('syno.')) && [3, 'webman'],
    (t) => t.location.includes('webman') && [2, 'redirect'],
    // DSM's own nginx error pages (403/404 on 80/443 when the admin UI is on a custom port) carry the copyright.
    (t) => t.bodyLower.includes('synology inc') && [2, 'dsm-page'],
  ],
  qnap: [
    (t) => /qnap|\bqts\b|quts/.test(t.titleLower) && [3, 'title'],
    (t) => (t.location.includes('/cgi-bin/') || t.bodyLower.includes('/cgi-bin/login')) && [2, 'cgi-bin'],
    (t) => t.bodyLower.includes('qnap') && [2, 'body'],
  ],
  fnos: [
    (t) => /飞牛|fnos/.test(t.titleLower) && [3, 'title'],
    (t) => t.bodyLower.includes('fnos') && [2, 'body'],
  ],
  unraid: [
    (t) => t.titleLower.includes('unraid') && [3, 'title'],
    (t) => t.bodyLower.includes('unraid') && [3, 'body'],
  ],
  truenas: [
    (t) => /truenas|freenas/.test(t.titleLower) && [3, 'title'],
    (t) => /truenas|freenas/.test(t.bodyLower) && [2, 'body'],
    (t) => t.location.startsWith('/ui') && [2, 'redirect'],
  ],
}

const PORT_HINTS = { synology: [5000, 5001], qnap: [8080], fnos: [5666, 5667] }

/** Pulls a model name from a QNAP authLogin.cgi answer (`<modelName><![CDATA[TS-453D]]></modelName>`). */
export function parseQnapModel(body) {
  const m = String(body || '').match(/<(?:displayModelName|modelName)>\s*(?:<!\[CDATA\[)?([^<\]]{1,40})/i)
  return m ? m[1].trim() : ''
}

/**
 * Classifies one host. `probe` = { ports: number[] (open), http: { [port]: {statusCode, headers, body} },
 * mac?, extra?: { qnapAuthLogin?: body } }. Returns { brand, confidence: 'high'|'medium'|'low', model, evidence[],
 * services[], adminPort } where brand is synology | qnap | fnos | unraid | truenas | generic (a file server with a
 * web page) | other (something else with open ports).
 */
export function classifyNas(probe = {}) {
  const open = new Set((probe.ports || []).map(Number))
  const http = probe.http || {}
  const texts = Object.entries(http).map(([port, res]) => ({ port: Number(port), ...textOf(res) }))
  const scores = {}
  const evidence = {}
  for (const [brand, rules] of Object.entries(RULES)) {
    let score = 0
    const ev = []
    for (const t of texts) {
      for (const rule of rules) {
        const hit = rule(t)
        if (hit) {
          score += hit[0]
          ev.push(`${hit[1]}:${t.port}`)
        }
      }
    }
    for (const p of PORT_HINTS[brand] || []) {
      if (open.has(p)) {
        score += 1
        ev.push(`port:${p}`)
      }
    }
    scores[brand] = score
    evidence[brand] = ev
  }
  const mac = normalizeMac(probe.mac)
  const ouiBrand = mac ? OUI_BRANDS[mac.slice(0, 8)] : ''
  if (ouiBrand) {
    scores[ouiBrand] += 2
    evidence[ouiBrand].push('oui')
  }
  const qnapModel = parseQnapModel(probe.extra?.qnapAuthLogin)
  if (qnapModel) {
    scores.qnap += 3
    evidence.qnap.push('authLogin')
  }

  let brand = 'other'
  let best = 0
  for (const [b, s] of Object.entries(scores)) {
    if (s > best) {
      best = s
      brand = b
    }
  }
  let confidence = 'low'
  if (best >= 4) confidence = 'high'
  else if (best >= 3) confidence = 'medium'
  else brand = 'other'

  const hasWeb = [...open].some((p) => WEB_PORTS.has(p))
  const hasShare = open.has(445) || open.has(2049) || open.has(548)
  if (brand === 'other' && hasShare && hasWeb) brand = 'generic'

  const services = [...open]
    .sort((a, b) => a - b)
    .map((port) => {
      const scheme = webSchemeForPort(port)
      const t = texts.find((x) => x.port === port)
      return {
        port,
        kind: scheme ? 'web-admin' : PORT_KINDS[port] || 'tcp',
        tls: scheme === 'https',
        title: t?.title ? t.title.slice(0, 60) : '',
      }
    })
  // A port whose page carries the brand's title is the admin UI; otherwise the brand's usual ports, skipping any
  // that answered 4xx/5xx (a DSM moved to a custom port still serves a 403 page on 80/443).
  const titled = brand === 'other' || brand === 'generic' ? [] : (evidence[brand] || [])
    .filter((e) => e.startsWith('title:'))
    .map((e) => Number(e.slice(6)))
    .sort((a, b) => Number(webSchemeForPort(b) === 'https') - Number(webSchemeForPort(a) === 'https'))
  const usable = (p) => {
    const r = http[p]
    if (!r) return true
    const code = Number(r.statusCode) || 0
    return code > 0 && code < 400
  }
  const adminPort =
    titled.find((p) => open.has(p)) || (ADMIN_PORTS[brand] || []).find((p) => open.has(p) && usable(p)) || 0
  return {
    brand,
    confidence: brand === 'other' || brand === 'generic' ? 'low' : confidence,
    model: qnapModel,
    evidence: brand === 'other' || brand === 'generic' ? [] : evidence[brand],
    services,
    adminPort,
  }
}

/**
 * How strongly one page looks like `brand`'s admin UI (0 = not at all). For 'generic' any titled page that is not an
 * error counts a little, so a manual pick list still has something to show.
 */
export function pageMatchesBrand(brand, res) {
  if (!res) return 0
  const t = textOf(res)
  const code = Number(res.statusCode) || 0
  let score = 0
  for (const rule of RULES[brand] || []) {
    const hit = rule(t)
    if (hit) score += hit[0]
  }
  if (score === 0 && t.title && code > 0 && code < 400 && !/^\d{3}\b/.test(t.title)) score = 1
  if (code >= 400) score = Math.max(0, score - 2)
  return score
}

/** Page title of a probe answer ('' when none). */
export function pageTitle(res) {
  return res ? textOf(res).title.slice(0, 80) : ''
}

/** Ports never worth an HTTP probe when hunting for a web admin page (mail, file sharing, databases…). */
export const NON_WEB_PORTS = new Set([
  21, 22, 23, 25, 53, 110, 111, 135, 137, 138, 139, 143, 389, 445, 465, 548, 587, 636, 662, 892, 993, 995, 2049,
  3260, 3261, 3263, 3264, 3265, 3306, 3307, 3493, 4045, 4190, 5432, 6379, 27017,
])

/** True for a brand the UI lists as a NAS (anything but 'other'). */
export function isNasBrand(brand) {
  return Boolean(brand) && brand !== 'other'
}
