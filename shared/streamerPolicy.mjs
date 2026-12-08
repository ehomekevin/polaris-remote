import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_POLICY_PATH = path.resolve(__dirname, '..', 'config', 'streamer-config.json')

export function loadStreamerConfig(configPath = DEFAULT_POLICY_PATH) {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    return {
      version: '1.0.9-fallback',
      disable_h265_codec: [],
      set_max_decoder_cap: [],
      transport: {
        preferLanDirect: true,
        relayFallbackTimeoutMs: 5000,
        maxLanBitrateMbps: 25,
        relayDefaultFps: 24,
        relayMaxWidth: 1440,
      },
    }
  }
}

function matchesRegexList(value, patterns = []) {
  if (!value || !Array.isArray(patterns) || patterns.length === 0) return false
  return patterns.some((pat) => {
    try {
      return new RegExp(pat, 'i').test(String(value))
    } catch {
      return false
    }
  })
}

/**
 * Evaluates UURemote-compatible streamer-config.json codec & decoder rules.
 */
export function evaluateStreamerPolicy({
  role = 'controller',
  platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
  gpuModel = '',
  brand = '',
  model = '',
} = {}) {
  const cfg = loadStreamerConfig()
  let allowH265 = true
  let maxDecoderCap = null
  const matchedRules = []

  for (const rule of cfg.disable_h265_codec || []) {
    if (!rule?.enable) continue
    if (rule.roles?.length && !rule.roles.includes(role)) continue
    if (rule.platforms?.length && !rule.platforms.includes(platform)) continue
    if (rule.graphic_cards?.length && !matchesRegexList(gpuModel, rule.graphic_cards)) continue
    allowH265 = false
    matchedRules.push({ type: 'disable_h265_codec', rule })
  }

  for (const rule of cfg.set_max_decoder_cap || []) {
    if (!rule?.enable) continue
    if (rule.platforms?.length && !rule.platforms.includes(platform)) continue
    if (rule.brands?.length && !rule.brands.some((b) => b.toLowerCase() === String(brand).toLowerCase())) continue
    if (rule.models?.length && !rule.models.some((m) => m.toLowerCase() === String(model).toLowerCase())) continue
    maxDecoderCap = { width: 1920, height: 1080, fps: 60 }
    matchedRules.push({ type: 'set_max_decoder_cap', rule })
  }

  return {
    configVersion: cfg.version || '1.0.9',
    allowH265,
    preferredCodecs: allowH265 ? ['H265', 'HEVC', 'H264', 'VP8'] : ['H264', 'VP8'],
    maxDecoderCap,
    matchedRules,
    transport: cfg.transport || {},
    rawConfig: cfg,
  }
}
