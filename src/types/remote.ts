export type DeviceOS = 'windows' | 'macos' | 'linux'
export type DeviceStatus = 'online' | 'controlled' | 'sleeping' | 'offline'
export type DeviceCategory = 'mine'

export type NavTab = 'all' | 'mine' | 'secondScreen' | 'assist' | 'plugins'

export interface BackboneNode {
  id: string
  name: string
  kind: 'lan' | 'aliyun' | 'cloudflare'
  url: string
  authToken?: string
  turnUrl?: string
  rttMs?: number
  online?: boolean
}

export interface MonitorInfo {
  id: string
  name: string
  resolution: string
  refreshRate: number
  isPrimary?: boolean
  isVirtual?: boolean
}

export interface QuickApp {
  id: string
  name: string
  category: string
  pinned: boolean
  color: string
  shortLabel: string
  running?: boolean
}

export interface DeviceSpecs {
  cpu: string
  gpu: string
  memory: string
  networkCard: string
  osVersion: string
}

export interface PeerCapabilities {
  screenCapture: boolean
  inputInjection: boolean
  realFs: boolean
  realTerminal: boolean
  realPortForward: boolean
}

export interface AccountProfile {
  accountId: string
  nickname: string
  email?: string
  phone?: string
  token?: string
  loggedIn: boolean
}

export interface ControlledSessionBannerState {
  sessionId: string
  fromClientId: string
  fromName: string
  mode: 'control' | 'view'
  sameAccount: boolean
  startedAt: number
}

export interface Device {
  id: string
  codeId: string // 9-digit EasyRemote ID e.g. "628 419 032"
  name: string
  os: DeviceOS
  category: DeviceCategory
  isLocal?: boolean
  isLivePeer?: boolean
  clientId?: string
  accountId?: string
  isSameAccount?: boolean
  allowSameAccountControl?: boolean
  isOfflineHistory?: boolean
  lastSeenAt?: number
  macAddress?: string
  runtime?: 'electron' | 'web'
  capabilities?: PeerCapabilities
  publicKeyHex?: string
  fingerprint?: string
  workspaceId?: string
  transportBadge?: 'lan' | 'tailscale' | 'cloud'
  availableRoutes?: Array<'lan' | 'tailscale' | 'cloud'>
  directWsUrl?: string
  isTrustedPeer?: boolean
  trustSource?: string
  isLanDirect?: boolean
  status: DeviceStatus
  controlledBy?: string
  controlledByClientId?: string
  controlledMinutes?: number
  wallpaper: string
  specs: DeviceSpecs
  monitors: MonitorInfo[]
  quickApps: QuickApp[]
  latencyMs: number
  ip: string
}

export interface FavoriteAssistDevice {
  id: string
  deviceId: string
  remark: string
  savedCode?: string
  online: boolean
  os: DeviceOS
  lastConnected: string
}

export type VideoQuality = 'auto' | 'speed' | 'normal' | 'hd' | 'bluray' | 'original'
export type VideoFps = 30 | 60 | 120 | 144
export type ResolutionMode = 'controller' | 'controlled' | 'custom'
export type ColorMode = 'normal' | 'trueColor'
export type MouseMode = 'smart' | 'controller' | 'controlled'
export type TouchInputMode = 'pointer' | 'touch'
export type WindowMode = 'fill' | 'adaptive' | 'actual' | 'small'
export type PrivacyMode = 'off' | 'blank' | 'closeScreen' | 'screensaver'

export type ConnectStage = 'signaling' | 'ice_stun' | 'negotiating' | 'first_frame' | 'connected'

export interface PasteFileTransferState {
  id: string
  fileName: string
  direction: 'upload' | 'download'
  progress: number
  speedMBps: number
  totalBytes: number
  status: 'running' | 'done' | 'error'
  targetPath: string
  errorDetail?: string
}

export type TransportPath = 'p2p-lan' | 'p2p-ice' | 'relay-turn' | 'relay-tcp' | 'native-hw' | 'loopback'

export interface LiveStreamStats {
  iceProtocol?: string
  iceRttMs?: number
  fps: number
  bitrateMbps: number
  rttMs: number
  jitterMs?: number
  resolution: string
  codec: string
  packetsLost: number
  routeLabel?: string
  transportPath?: TransportPath
  activeChannels?: string[]
  negotiatedAbilities?: Record<string, boolean>
}

export interface RemoteSessionConfig {
  sessionId: string
  deviceId: string
  remoteClientId?: string
  isRealStream?: boolean
  isLoopback?: boolean
  deviceName: string
  deviceOs: DeviceOS
  isPartnerAssist?: boolean
  mode: 'control' | 'view'
  minimized: boolean
  fullscreen: boolean
  toolbarExpanded: boolean
  quality: VideoQuality
  fps: VideoFps
  resolutionMode: ResolutionMode
  customResolution: string
  colorMode: ColorMode
  hdrEnabled: boolean
  mouseMode: MouseMode
  gameMouseMode: boolean
  windowMode: WindowMode
  smallWindowOpacity: number
  highSpeedTransit: boolean
  transportPath?: TransportPath
  activeMonitorId: string
  privacyMode: PrivacyMode
  screensaverPreset: string
  remoteMute: boolean
  autoLockOnDisconnect: boolean
  playRemoteAudio: boolean
  volume: number
  micEnabled: boolean
  clipboardSync: boolean
  gamepadEnabled: boolean
  launchAppId?: string
  launchAppName?: string
  connectedAt: number
  negotiatedAbilities?: Record<string, boolean>
  hideFloatingBallInFullscreen?: boolean
  toolbarHidden?: boolean
  showNetworkHud?: boolean
  gameMouseSpeed?: number
  customBitrateEnabled?: boolean
  customBitrateMbps?: number
  smallWindowTopMost?: boolean
  nativeEngineEnabled?: boolean
  nativeCodec?: 'h264' | 'hevc'
  sharpnessLevel?: number
  nativeDirectMedia?: boolean
  touchInputMode?: TouchInputMode
  touchPointerSpeed?: number
  autoRotateMobileDisplay?: boolean
}

export interface RemoteCursorShape {
  shapeHash: string
  hotspotX: number
  hotspotY: number
  width: number
  height: number
  pngBase64: string
  visible?: boolean
}

export interface IncomingSessionRequest {
  /** Sender device key as stamped by a trusted hub (own LAN hub or authority server). */
  fromVerifiedPublicKeyHex?: string
  sessionId: string
  fromClientId: string
  fromName: string
  fromOs: DeviceOS
  fromPublicKeyHex?: string
  fromFingerprint?: string
  fromWorkspaceId?: string
  peerAuth?: {
    publicKeyHex: string
    signatureHex: string
    timestampMs: number
    deviceCert?: Record<string, any> | null
    crl?: Record<string, any> | null
  } | null
  mode: 'control' | 'view'
  sameAccount?: boolean
  verifyCode?: string
  isLanDirect?: boolean
  reason?: 'same_account' | 'assist_code' | 'confirmation' | 'web_gesture'
}

export interface FileNode {
  id: string
  name: string
  isDir: boolean
  sizeBytes: number
  modifiedAt: string
  children?: FileNode[]
}

export interface TransferTask {
  id: string
  fileName: string
  direction: 'upload' | 'download'
  sizeBytes: number
  progress: number
  speedMBps: number
  status: 'running' | 'paused' | 'done' | 'cancelled'
  targetPath: string
  isFolder?: boolean
  isRealTransfer?: boolean
}

export interface PortMappingRule {
  id: string
  deviceId: string
  targetClientId?: string
  name: string
  protocol: 'TCP' | 'UDP'
  localPort: number
  remoteHost: string
  remotePort: number
  enabled: boolean
  bytesTransferred: string
  transportMode?: 'binary' | 'json'
  lastErrorCode?: string
  lastError?: string
}

export interface SecondScreenTarget {
  id: string
  name: string
  model: string
  os: 'ios' | 'android'
  online: boolean
  resolution: string
}

export type SecondScreenScaleMode = 'large' | 'balanced' | 'compact'

export interface SecondScreenReceiverDevice {
  label: string
  cssWidth: number
  cssHeight: number
  physWidth: number
  physHeight: number
  dpr: number
  orientation: 'landscape' | 'portrait'
  scaleMode?: SecondScreenScaleMode
}

export interface SecondScreenState {
  connectedTargetId: string | null
  direction: 'landscape' | 'portrait'
  frameRate: 60 | 120
  position: 'right' | 'left' | 'top'
  connecting: boolean
  active?: boolean
  token?: string
  lanUrl?: string
  publicUrl?: string
  virtualDisplayId?: number
  width?: number
  height?: number
  pixelWidth?: number
  pixelHeight?: number
  hiDPI?: boolean
  codec?: 'jpeg' | 'h264'
  resolutionMode?: 'auto' | 'manual'
  scaleMode?: SecondScreenScaleMode
  receiverDevice?: SecondScreenReceiverDevice
  clientConnected?: boolean
  framesSent?: number
  captureEngine?: 'native' | 'electron-fallback'
  lastError?: string
  /** Token-less receivers (TV / PWA) waiting for this host's approval on the local LAN hub. */
  pairRequests?: SecondScreenPairRequest[]
}

export interface SecondScreenPairRequest {
  pairId: string
  pairCode: string
  receiverIp: string
  deviceLabel: string
  expiresAt: number
}

export type SettingCategory = 'general' | 'keyboard' | 'shortcut' | 'security' | 'network' | 'about'

export interface AppSettings {
  // 外观主题
  theme?: 'light' | 'dark'
  // 账号
  account: AccountProfile
  // 常规
  autoStart: boolean
  closeAction: 'hide' | 'quit'
  preventSleep: 'always' | 'power' | 'never'
  autoVirtualDisplay: boolean
  preferNativeEngine: boolean
  fileReceiveDir: string
  dragDropOverlay: boolean
  // 键盘
  systemShortcutPriority: 'controller' | 'remote'
  controllerOnlyShortcuts: string[]
  macToWinMapping: {
    command: 'Win' | 'Ctrl'
    option: 'Alt' | 'Win'
    control: 'Ctrl' | 'Alt' | 'Win'
    deleteKey: 'Backspace' | 'Delete'
  }
  // 快捷键
  unlockPrivacyShortcut: string
  toggleFullscreenShortcut: string
  unlockMouseShortcut: string
  toggleToolbarShortcut: string
  cycleDisplayShortcut: string
  // 安全
  allowSameAccountControl: boolean
  clientSecurityLockEnabled: boolean
  clientSecurityLockPassword: string
  clientSecurityLockUnlocked: boolean
  defaultPrivacyMode: PrivacyMode
  defaultAutoLock: boolean
  customPrivacyWallpaper?: string
  // 网络
  networkMode?: NetworkMode
  lanDiscoveryEnabled?: boolean
  allowLanDiscovery?: boolean
  pluginAuthPolicy?: 'trusted-silent' | 'always-confirm'
  cloudSignalingUrl?: string
  cloudMeshOverlay?: boolean
  tailscaleSyncToList?: boolean
  tailscalePriorityMedia?: boolean
  zeroServerWanBridge?: 'tailscale' | 'blind-ws' | 'none'
  zeroServerBlindUrl?: string
  selfHostedSignalingUrl?: string
  selfHostedSignalingToken?: string
  /** Hub URL most recently entered via direct connect (another device's LAN hub): never an authority hub. */
  directConnectSignalingUrl?: string
  signalingUrl: string
  signalingToken?: string
  backboneNodes?: BackboneNode[]
  activeBackboneNodeId?: string
  customRelayServers?: CustomRelayServer[]
  preferCustomRelayFirst?: boolean
  proxyMode: 'none' | 'system' | 'manual'
  proxyHost: string
  proxyPort: string
  proxyUsername: string
  proxyPassword: string
}

export type NetworkMode = 'cloud' | 'tailscale' | 'zero-ca' | 'self-hosted'

export interface LanDiscoveredPeer {
  id: string
  host: string
  port: number
  wsUrl: string
  hostname: string
  deviceName: string
  os: DeviceOS
  rttMs: number
  publicKeyHex?: string
  fingerprint?: string
  workspaceId?: string
  accountId?: string
  sameAccountMatch?: boolean
  isPeerHost?: boolean
  clients?: number
}

export interface CustomRelayServer {
  id: string
  name: string
  urls: string[]
  username?: string
  credential?: string
  enabled: boolean
}

export interface PeerPoolEntrySummary {
  wsUrl: string
  connected: boolean
  rttMs: number
  hostClientId?: string
  hostName?: string
  lastUsedAt: number
}

export interface ToastItem {
  id: string
  type: 'success' | 'info' | 'warning' | 'error'
  message: string
}

export interface PluginDiscoveredTarget {
  id: string
  name: string
  kind?: string
  status?: 'online' | 'offline' | 'installed'
  transport?: string
  description?: string
  appName?: string
  appPath?: string
  windowId?: number
  pid?: number
  bounds?: { x: number; y: number; width: number; height: number }
  isAiPriority?: boolean
  wsUrl?: string
  url?: string
  sshTarget?: string
  port?: number
  host?: string
  password?: string
  width?: number
  height?: number
  [key: string]: any
}

export interface PluginSessionView {
  sessionId: string
  pluginId: string
  pluginName: string
  targetId: string
  targetName: string
  deviceId: string
  deviceName: string
  clientId?: string
  isLocal: boolean
  streamMode: 'frames' | 'webview' | 'terminal'
  transport?: string
  url?: string
  width?: number
  height?: number
  quickActions?: Array<{ id: string; label: string; icon?: string; shortcut?: string; confirm?: boolean }>
}
