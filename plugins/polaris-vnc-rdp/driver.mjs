import crypto from 'node:crypto'
import net from 'node:net'
import readline from 'node:readline'
import zlib from 'node:zlib'

let currentConfig = {}
const sessions = new Map()

function sendNotification(method, params) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
}
function sendResult(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}
function sendError(id, message, code = -32000) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

// CRC32 + minimal RGBA -> PNG encoder (zero native deps)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typeAndData), 0)
  return Buffer.concat([len, typeAndData, crc])
}

function encodeRgbaToPng(rgba, width, height) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const compressed = zlib.deflateSync(raw, { level: 1 })
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function reverseByteBits(b) {
  let out = 0
  for (let i = 0; i < 8; i += 1) {
    out = (out << 1) | ((b >> i) & 1)
  }
  return out
}

function encryptVncChallenge(challenge, password = '') {
  const key = Buffer.alloc(8, 0)
  const pw = Buffer.from(String(password || ''), 'utf8')
  for (let i = 0; i < Math.min(8, pw.length); i += 1) {
    key[i] = reverseByteBits(pw[i])
  }
  const cipher = crypto.createCipheriv('des-ecb', key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(challenge), cipher.final()])
}

function stopSession(sessionId, reason = 'stopped') {
  const sess = sessions.get(sessionId)
  if (!sess) return
  sessions.delete(sessionId)
  if (sess.pollTimer) clearInterval(sess.pollTimer)
  if (sess.sock) {
    try {
      sess.sock.destroy()
    } catch {
      // ignore
    }
  }
  sendNotification('session.stopped', { sessionId, reason })
}

async function startVncSession({ sessionId, targetId, host, port = 5900, password = '' }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port })
    let buf = Buffer.alloc(0)
    let stage = 'version'
    let width = 1024
    let height = 768
    let fb = Buffer.alloc(width * height * 4, 255)
    let bpp = 32
    let bigEndian = false
    let seq = 0
    let pendingRects = 0
    let activeRect = null
    let buttonMask = 0

    const sess = {
      sessionId,
      targetId,
      sock,
      get width() {
        return width
      },
      get height() {
        return height
      },
      sendPointer(x, y, mask) {
        buttonMask = mask
        const p = Buffer.alloc(6)
        p[0] = 5
        p[1] = mask & 0xff
        p.writeUInt16BE(Math.max(0, Math.min(width - 1, Math.round(x))), 2)
        p.writeUInt16BE(Math.max(0, Math.min(height - 1, Math.round(y))), 4)
        sock.write(p)
      },
      sendKey(keysym, down) {
        const p = Buffer.alloc(8)
        p[0] = 4
        p[1] = down ? 1 : 0
        p.writeUInt32BE(keysym >>> 0, 4)
        sock.write(p)
      },
      requestUpdate(incremental) {
        const p = Buffer.alloc(10)
        p[0] = 3
        p[1] = incremental ? 1 : 0
        p.writeUInt16BE(0, 2)
        p.writeUInt16BE(0, 4)
        p.writeUInt16BE(width, 6)
        p.writeUInt16BE(height, 8)
        sock.write(p)
      },
      pollTimer: null,
    }

    const sendSetPixelFormatAndEncodings = () => {
      // SetPixelFormat: 32bpp RGBA little endian
      const spf = Buffer.alloc(20, 0)
      spf[0] = 0
      spf[4] = 32
      spf[5] = 24
      spf[6] = 0
      spf[7] = 1
      spf.writeUInt16BE(255, 8)
      spf.writeUInt16BE(255, 10)
      spf.writeUInt16BE(255, 12)
      spf[14] = 0
      spf[15] = 8
      spf[16] = 16
      sock.write(spf)
      // SetEncodings: Raw (0) + CopyRect (1)
      const enc = Buffer.alloc(12, 0)
      enc[0] = 2
      enc.writeUInt16BE(2, 2)
      enc.writeInt32BE(0, 4)
      enc.writeInt32BE(1, 8)
      sock.write(enc)
    }

    const connectTimer = setTimeout(() => {
      reject(new Error(`VNC 连接超时 (${host}:${port})`))
      sock.destroy()
    }, 9000)

    sock.on('error', (err) => {
      clearTimeout(connectTimer)
      if (stage !== 'ready') reject(err)
      else stopSession(sessionId, err?.message || 'vnc_socket_error')
    })

    sock.on('close', () => {
      if (sessions.has(sessionId)) stopSession(sessionId, 'vnc_closed')
    })

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        if (stage === 'version') {
          if (buf.length < 12) return
          const ver = buf.subarray(0, 12).toString('ascii')
          buf = buf.subarray(12)
          sock.write(ver.startsWith('RFB 003.008') ? 'RFB 003.008\n' : 'RFB 003.003\n')
          stage = 'sec_types'
        } else if (stage === 'sec_types') {
          if (buf.length < 1) return
          const n = buf[0]
          if (n === 0) {
            if (buf.length < 5) return
            const len = buf.readUInt32BE(1)
            if (buf.length < 5 + len) return
            const reason = buf.subarray(5, 5 + len).toString('utf8')
            clearTimeout(connectTimer)
            reject(new Error(`VNC 拒绝握手: ${reason}`))
            sock.destroy()
            return
          }
          if (buf.length < 1 + n) return
          const types = Array.from(buf.subarray(1, 1 + n))
          buf = buf.subarray(1 + n)
          if (types.includes(1)) {
            sock.write(Buffer.from([1]))
            stage = 'sec_result'
          } else if (types.includes(2)) {
            sock.write(Buffer.from([2]))
            stage = 'vnc_auth'
          } else {
            clearTimeout(connectTimer)
            reject(new Error(`暂不支持的 VNC 认证类型: ${types.join(',')}`))
            sock.destroy()
            return
          }
        } else if (stage === 'vnc_auth') {
          if (buf.length < 16) return
          const challenge = buf.subarray(0, 16)
          buf = buf.subarray(16)
          try {
            sock.write(encryptVncChallenge(challenge, password))
            stage = 'sec_result'
          } catch (err) {
            clearTimeout(connectTimer)
            reject(new Error(`VNCAuth DES 认证失败: ${err?.message || err}`))
            sock.destroy()
            return
          }
        } else if (stage === 'sec_result') {
          if (buf.length < 4) return
          const resCode = buf.readUInt32BE(0)
          buf = buf.subarray(4)
          if (resCode !== 0) {
            clearTimeout(connectTimer)
            reject(new Error(`VNC 认证失败 (code=${resCode})`))
            sock.destroy()
            return
          }
          sock.write(Buffer.from([1])) // ClientInit shared=1
          stage = 'server_init'
        } else if (stage === 'server_init') {
          if (buf.length < 24) return
          const nameLen = buf.readUInt32BE(20)
          if (buf.length < 24 + nameLen) return
          width = buf.readUInt16BE(0)
          height = buf.readUInt16BE(2)
          bpp = buf[4]
          bigEndian = buf[6] !== 0
          buf = buf.subarray(24 + nameLen)
          fb = Buffer.alloc(width * height * 4, 255)
          sendSetPixelFormatAndEncodings()
          sessions.set(sessionId, sess)
          stage = 'ready'
          clearTimeout(connectTimer)
          sess.requestUpdate(false)
          sess.pollTimer = setInterval(() => {
            if (sessions.has(sessionId)) sess.requestUpdate(true)
          }, 120)
          resolve({ ok: true, sessionId, streamMode: 'frames', width, height })
        } else if (stage === 'ready') {
          if (pendingRects > 0) {
            if (!activeRect) {
              if (buf.length < 12) return
              activeRect = {
                x: buf.readUInt16BE(0),
                y: buf.readUInt16BE(2),
                w: buf.readUInt16BE(4),
                h: buf.readUInt16BE(6),
                enc: buf.readInt32BE(8),
              }
              buf = buf.subarray(12)
            }
            if (activeRect.enc === 0) {
              const need = activeRect.w * activeRect.h * (bpp / 8)
              if (buf.length < need) return
              const pix = buf.subarray(0, need)
              buf = buf.subarray(need)
              for (let row = 0; row < activeRect.h; row += 1) {
                const dy = activeRect.y + row
                if (dy >= height) break
                for (let col = 0; col < activeRect.w; col += 1) {
                  const dx = activeRect.x + col
                  if (dx >= width) break
                  const sOff = (row * activeRect.w + col) * 4
                  const dOff = (dy * width + dx) * 4
                  if (bigEndian) {
                    fb[dOff] = pix[sOff + 3]
                    fb[dOff + 1] = pix[sOff + 2]
                    fb[dOff + 2] = pix[sOff + 1]
                  } else {
                    fb[dOff] = pix[sOff]
                    fb[dOff + 1] = pix[sOff + 1]
                    fb[dOff + 2] = pix[sOff + 2]
                  }
                  fb[dOff + 3] = 255
                }
              }
              activeRect = null
              pendingRects -= 1
              if (pendingRects === 0) {
                seq += 1
                const png = encodeRgbaToPng(fb, width, height)
                sendNotification('session.frame', {
                  sessionId,
                  targetId,
                  dataUrl: `data:image/png;base64,${png.toString('base64')}`,
                  width,
                  height,
                  frameSeq: seq,
                  ts: Date.now(),
                })
              }
            } else {
              activeRect = null
              pendingRects = 0
              return
            }
          } else {
            if (buf.length < 1) return
            const msgType = buf[0]
            if (msgType === 0) {
              if (buf.length < 4) return
              pendingRects = buf.readUInt16BE(2)
              buf = buf.subarray(4)
            } else if (msgType === 2) {
              buf = buf.subarray(1)
            } else if (msgType === 3) {
              if (buf.length < 8) return
              const len = buf.readUInt32BE(4)
              if (buf.length < 8 + len) return
              buf = buf.subarray(8 + len)
            } else {
              buf = buf.subarray(1)
            }
          }
        }
      }
    })
  })
}

async function handleRequest(req) {
  const { id, method, params = {} } = req
  if (params.config && typeof params.config === 'object') {
    currentConfig = { ...currentConfig, ...params.config }
  }
  switch (method) {
    case 'plugin.health':
      return sendResult(id, { ok: true, status: 'ready', summary: 'RFB 3.8 VNC 直连协议与 RDP 配置桥接就绪' })
    case 'plugin.discover': {
      const hosts = Array.isArray(currentConfig.hosts) ? currentConfig.hosts : []
      return sendResult(id, {
        ok: true,
        targets: hosts.map((h, i) => ({
          id: String(h.id || `${h.host}:${h.port || 5900}` || `vnc_${i}`),
          name: String(h.name || `${h.host}:${h.port || 5900}`),
          kind: String(h.protocol || 'vnc'),
          status: h.host ? 'online' : 'offline',
          transport: 'rfb-3.8',
          host: h.host,
          port: Number(h.port || 5900),
          password: h.password || '',
          description: `${String(h.protocol || 'VNC').toUpperCase()} · ${h.host}:${h.port || 5900}`,
        })),
      })
    }
    case 'plugin.launch': {
      const raw = String(params.input || '').trim()
      if (!raw) return sendError(id, '请输入 host:port（如 192.168.1.50:5900）')
      const [host, portStr] = raw.split(':')
      return sendResult(id, {
        ok: true,
        target: {
          id: `${host}:${portStr || 5900}`,
          name: `VNC (${host}:${portStr || 5900})`,
          host,
          port: Number(portStr || 5900),
          kind: 'vnc',
          status: 'online',
          transport: 'rfb-3.8',
          description: `即时直连 ${host}:${portStr || 5900}`,
        },
      })
    }
    case 'session.start': {
      const sessionId = String(params.sessionId || `vnc_${Date.now()}`)
      const targetId = String(params.targetId || '')
      let host = String(params.host || '')
      let port = Number(params.port || 5900)
      let password = String(params.password || '')
      if (!host && targetId.includes(':')) {
        const parts = targetId.split(':')
        host = parts[0]
        port = Number(parts[1] || 5900)
      }
      if (!host) return sendError(id, '缺少 VNC 主机地址')
      try {
        return sendResult(id, await startVncSession({ sessionId, targetId, host, port, password }))
      } catch (err) {
        return sendError(id, err?.message || String(err))
      }
    }
    case 'session.input': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess) return sendResult(id, { ok: false })
      const ev = params.event || {}
      const px = (ev.nx ?? 0.5) * sess.width
      const py = (ev.ny ?? 0.5) * sess.height
      const kind = String(ev.kind || ev.type || '')
      if (kind === 'mouse_move') sess.sendPointer(px, py, ev.dragging ? 1 : 0)
      else if (kind === 'mouse_down') sess.sendPointer(px, py, ev.button === 'right' ? 4 : 1)
      else if (kind === 'mouse_up') sess.sendPointer(px, py, 0)
      else if (kind === 'mouse_wheel') {
        const bit = Number(ev.dy || 0) < 0 ? 8 : 16
        sess.sendPointer(px, py, bit)
        sess.sendPointer(px, py, 0)
      } else if (kind === 'text_input' && ev.text) {
        for (const ch of String(ev.text)) {
          const code = ch.codePointAt(0)
          if (code) {
            sess.sendKey(code, true)
            sess.sendKey(code, false)
          }
        }
      }
      return sendResult(id, { ok: true })
    }
    case 'session.action': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess) return sendResult(id, { ok: false })
      if (params.actionId === 'refresh') sess.requestUpdate(false)
      if (params.actionId === 'ctrl_alt_del') {
        sess.sendKey(0xffe3, true)
        sess.sendKey(0xffe9, true)
        sess.sendKey(0xffff, true)
        sess.sendKey(0xffff, false)
        sess.sendKey(0xffe9, false)
        sess.sendKey(0xffe3, false)
      }
      return sendResult(id, { ok: true })
    }
    case 'session.resize':
    case 'session.ack':
      return sendResult(id, { ok: true })
    case 'session.stop':
      stopSession(String(params.sessionId || ''), 'client_stop')
      return sendResult(id, { ok: true })
    default:
      return sendError(id, `Unknown method: ${method}`, -32601)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req = null
  try {
    req = JSON.parse(trimmed)
    await handleRequest(req)
  } catch (err) {
    process.stderr.write(`[polaris.protocol.vnc] error: ${err?.message || err}\n`)
    // Answer the request anyway: without a reply the host waits out its RPC timeout and reports only that.
    if (req?.id !== undefined && req?.id !== null) sendError(req.id, err?.message || String(err))
  }
})
