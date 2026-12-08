export const DEFAULT_PLUGIN_REGISTRY_URL: string

export interface PluginCatalogEntry {
  id: string
  name: string
  version: string
  category: string
  author: string
  description: string
  driverType: 'stdio-driver' | 'webview-bridge'
  runtime: string
  installKind: 'builtin' | 'scaffold-template' | 'github'
  featured?: boolean
  tags?: string[]
  permissions: string[]
  highlights?: string[]
  repoUrl?: string
}

export const BUILTIN_PLUGIN_CATALOG: PluginCatalogEntry[]
