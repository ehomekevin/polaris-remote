export const PLUGIN_PROTOCOL_VERSION: number
export const PLUGIN_CATEGORIES: Array<{ id: string; label: string; desc: string }>
export const PLUGIN_CATEGORY_IDS: string[]
export const PLUGIN_DRIVER_TYPES: string[]
export const PLUGIN_RUNTIMES: string[]
export const PLUGIN_PERMISSIONS: string[]
export const PLUGIN_PERMISSION_LABELS: Record<
  string,
  { label: string; risk: 'low' | 'medium' | 'high'; desc: string }
>

export interface PluginConfigField {
  key: string
  label: string
  type: 'string' | 'number' | 'boolean' | 'password' | 'json' | 'select'
  default?: any
  placeholder?: string
  description?: string
  required?: boolean
  options?: Array<{ label: string; value: string }>
}

export interface PluginQuickAction {
  id: string
  label: string
  icon?: string
  shortcut?: string
  confirm?: boolean
}

export interface PluginManifest {
  protocolVersion: number
  id: string
  name: string
  version: string
  description: string
  author: string
  homepage?: string
  icon?: string
  category: string
  driverType: 'stdio-driver' | 'webview-bridge'
  runtime: 'node' | 'python3' | 'binary' | 'webview'
  entry: string
  permissions: string[]
  configSchema: PluginConfigField[]
  quickActions: PluginQuickAction[]
  capabilities: {
    discover: boolean
    launch: boolean
    video: boolean
    terminal: boolean
    webview: boolean
    input: boolean
    remoteRelay: boolean
  }
  streamMode: string
  launchHint?: string
  presets?: any[]
}

export function validatePluginManifest(raw: unknown): {
  ok: boolean
  errors: string[]
  manifest?: PluginManifest
}

export function normalizePluginConfig(
  configSchema: PluginConfigField[],
  rawConfig?: Record<string, any>
): Record<string, any>

export function buildPluginScaffoldFiles(spec?: {
  id?: string
  name?: string
  description?: string
  author?: string
  category?: string
  driverType?: 'stdio-driver' | 'webview-bridge'
  runtime?: 'node' | 'python3' | 'binary'
  permissions?: string[]
  targetUrl?: string
}): Record<string, string>
