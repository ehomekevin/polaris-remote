export interface CapacitorCliConfig {
  appId: string
  appName: string
  webDir: string
  bundledWebRuntime?: boolean
  server?: {
    androidScheme?: 'http' | 'https'
    iosScheme?: string
    allowNavigation?: string[]
  }
  ios?: {
    contentInset?: 'automatic' | 'scrollableAxes' | 'never' | 'always'
    allowsLinkPreview?: boolean
    scrollEnabled?: boolean
  }
  android?: {
    allowMixedContent?: boolean
    captureInput?: boolean
    webContentsDebuggingEnabled?: boolean
  }
}

const config: CapacitorCliConfig = {
  appId: 'com.polaris.easyremote',
  appName: 'Polaris Remote',
  webDir: 'dist',
  bundledWebRuntime: false,
  server: {
    androidScheme: 'https',
    iosScheme: 'https',
  },
  ios: {
    contentInset: 'never',
    allowsLinkPreview: false,
    scrollEnabled: false,
  },
  android: {
    allowMixedContent: true,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
}

export default config
