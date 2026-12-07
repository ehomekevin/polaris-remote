import { MonitorInfo, PeerCapabilities } from './remote'

export interface UpdateDownloadProgress {
  phase: 'idle' | 'downloading' | 'verifying_hash' | 'verifying_signature' | 'ready' | 'installing' | 'failed'
  version: string | null
  percent: number
  receivedBytes: number
  totalBytes: number
  speedBps: number
  etaSec: number | null
  dmgPath: string | null
  error: string | null
}

export interface UpdateViewModel {
  currentVersion: string
  status: 'idle' | 'latest' | 'available' | 'required' | 'unreachable' | 'rejected'
  statusText: string
  source?: 'server' | 'github-signed' | 'github-release'
  verifiedSignature?: boolean
  releaseUrl?: string | null
  latestVersion: string | null
  minSupportedVersion: string | null
  releaseNotes: string
  downloadUrl: string | null
  dmgSha256: string | null
  publishedAt: number | null
  lastCheckedAt: string | null
  download: UpdateDownloadProgress
}

export interface NativeDisplayMode {
  width: number
  height: number
  refreshRate: number
  hidpi?: boolean
}

export interface DirectConnectEndpoint {
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  wsUrl: string
  iface: string
}

export interface DeviceIdentitySummary {
  publicKeyHex: string
  fingerprint: string
}

export interface WorkspaceCaSummary {
  configured: boolean
  isAdmin: boolean
  workspaceId: string
  workspaceName: string
  rootPublicKeyHex: string
  rootFingerprint: string
  deviceCert: Record<string, any> | null
  crl: Record<string, any> | null
}

export type TrustPermission = 'full' | 'view' | 'second-screen'
export type TrustSource = 'account' | 'code' | 'lan-pairing' | 'manual' | 'legacy' | 'receiver-pairing'

export interface TrustedPeerRecord {
  /** 'p256': a P7 second-screen receiver (browser page / TV); always permission 'second-screen'. */
  alg: 'ed25519' | 'p256'
  publicKeyHex: string
  fingerprint: string
  name: string
  os: string
  runtime?: string
  codeId: string
  directUrl: string
  /** What this device lets the peer do when it controls this device. */
  permission: TrustPermission
  source: TrustSource
  remember: boolean
  accountId?: string
  trustedAt: number
  lastSeenAt: number
  e2eSeenAt?: number
  /** P7 receivers: 'webcrypto' | 'keystore' | 'software' (shown as the protection level). */
  keyProtection?: string
  /** D4b: a paired TV allowed to control this computer (main screen + keyboard/mouse). */
  controlGrant?: { mode: 'control' | 'view'; source: 'host' | 'account'; grantedAt: number }
}

/** D4b: the TV controlling this computer right now, and the global switches. */
export interface TvControlState {
  ok: boolean
  active: boolean
  sid?: string
  name?: string
  fingerprint?: string
  mode?: 'control' | 'view'
  receiverIp?: string
  startedAt?: number
  allowTvControl: boolean
  lockAfter: boolean
}

export interface SecondScreenConnectedReceiver {
  publicKeyHex: string
  fingerprint: string
  runtime: 'web' | 'tv'
  keyProtection: 'webcrypto' | 'keystore' | 'software'
  name: string
  receiverIp: string
  receiverId: string | null
  attached: boolean
  pairing: boolean
}

export interface SecondScreenReceiversState {
  ok: boolean
  paired: TrustedPeerRecord[]
  connected: SecondScreenConnectedReceiver[]
  legacySecondScreen: boolean
  hostKeyFingerprint: string
}

/** P7: a TV that answered "search for TVs" (UDP 9448). */
export interface NearbyTv {
  address: string
  name: string
  receiverFp: string
  state: 'idle' | 'connecting' | 'pairing' | 'waiting' | 'streaming' | 'prompt'
  /** The TV has pinned this computer. */
  paired: boolean
  connectedToMe: boolean
  connectedElsewhere: boolean
}

export interface DeviceProof {
  publicKeyHex: string
  signatureHex: string
  ts: number
}

export interface DeviceCaInfo {
  kid: string
  alg: 'ed25519'
  publicKeyHex: string
}

export interface AccountDeviceCert {
  schema: 1
  payload: {
    purpose: string
    accountId: string
    alg: 'ed25519'
    devicePublicKeyHex: string
    deviceName: string
    deviceOs: string
    issuedAt: number
    expiresAt: number
    kid: string
    approval?: Record<string, any>
  }
  signatureHex: string
}

export interface PeerAuthProof {
  accountCert?: AccountDeviceCert | null
  publicKeyHex: string
  fingerprint?: string
  signatureHex: string
  timestampMs: number
  deviceCert?: Record<string, any> | null
  crl?: Record<string, any> | null
  /** Y1: the controller's ephemeral key for the session key, signed with its device key. */
  e2e?: E2eControllerBlock
}

/** Y1 end-to-end identity binding (networking.md D7). */
export type E2eLevel = 'verified' | 'session' | 'unverified'
export interface E2eControllerBlock {
  v: number
  kex: 'x25519'
  ephPub: string
  sig: string
}
export interface E2eHostAuth {
  v: number
  alg: string
  publicKeyHex: string
  kex: 'x25519'
  ephPub: string
  ts: number
  sig: string
  [extra: string]: unknown
}
export interface E2eSdpBinding {
  v: number
  epoch: number
  seq: number
  iceRestart: boolean
  fps: string[]
  peerFps?: string[]
  mac: string
}
export type E2eRole = 'controller' | 'host'
export interface E2eResult {
  ok: boolean
  reason?: string
  legacy?: boolean
  level?: E2eLevel
  verificationCode?: string
}
export interface E2eDirKeys {
  key: Uint8Array
  prefix: Uint8Array
}

export interface NativeSystemInfo {
  hostname: string
  os: 'macos' | 'windows' | 'linux'
  osVersion: string
  cpu: string
  memory: string
  networkCard: string
  ip: string
  macAddress?: string
  accessibilityTrusted: boolean
  screenRecordingStatus?: string
  defaultSignalingUrl?: string
  helperAvailable: boolean
  monitors: MonitorInfo[]
  hasTmux?: boolean
  streamerPolicy?: Record<string, any>
  abilityMap?: Record<string, any>
  capabilities?: Partial<PeerCapabilities>
  deviceIdentity?: DeviceIdentitySummary
  directEndpoints?: DirectConnectEndpoint[]
}

export interface NativeFsEntry {
  id: string
  name: string
  isDir: boolean
  sizeBytes: number
  modifiedAt: string
}

export type PrivacyPermissionStatus =
  | 'granted'
  | 'denied'
  | 'not-determined'
  | 'restricted'
  | 'unknown'

export interface PrivacyPermissionsReport {
  ok: boolean
  platform: string
  appPath: string
  permissions: {
    screenRecording: PrivacyPermissionStatus
    accessibility: PrivacyPermissionStatus
    inputMonitoring: PrivacyPermissionStatus
    fullDiskAccess: PrivacyPermissionStatus
  }
}

export interface NasSubnet {
  subnetId: string
  iface: string
  cidr: string
  selfIp?: string
  clamped?: boolean
  hostCount?: number
}

export type NasBrand = 'synology' | 'qnap' | 'fnos' | 'unraid' | 'truenas' | 'generic' | 'other'

export interface NasService {
  port: number
  kind: 'web-admin' | 'smb' | 'nfs' | 'afp' | 'ssh' | 'webdav' | 'tcp'
  tls: boolean
  title: string
}

export interface NasDevice {
  ip: string
  mac: string
  brand: NasBrand
  confidence: 'high' | 'medium' | 'low'
  model: string
  evidence: string[]
  services: NasService[]
  adminPort: number
}

export interface NasScanJob {
  ok: boolean
  code?: string
  error?: string
  reused?: boolean
  scanId?: string
  subnet?: { subnetId: string; cidr: string; iface: string }
  done?: boolean
  cancelled?: boolean
  /** unverified: hosts that answered but are not in the ARP table (a local TUN proxy answered for them). */
  progress?: { phase: 'sweep' | 'identify'; done: number; total: number; unverified?: number }
  devices?: NasDevice[]
  startedAt?: number
  finishedAt?: number
}

export interface NasAdminCandidate {
  port: number
  tls: boolean
  statusCode: number
  title: string
  score: number
}

export interface NasDeepJob {
  ok: boolean
  code?: string
  error?: string
  reused?: boolean
  jobId?: string
  ip?: string
  brand?: string
  done?: boolean
  cancelled?: boolean
  progress?: { phase: string; done: number; total: number }
  candidates?: NasAdminCandidate[]
}

/** NAS P2: one SMB share as listed by the host. */
export interface NasShare {
  name: string
  type: string
  comment: string
}

/** NAS P2: a share mounted on the host (`path` is absolute on the host: /Volumes/x or \\\\ip\\share). */
export interface NasMount {
  mountId: string
  ip: string
  share: string
  username: string
  path: string
  owned: boolean
}

export interface NasFileResult {
  ok: boolean
  code?: string
  error?: string
  reused?: boolean
  guest?: boolean
  shares?: NasShare[]
  mountId?: string
  path?: string
  mounts?: NasMount[]
  supported?: boolean
}

/** NAS P2 request fields; the password is used once and never stored. */
export interface NasMountParams {
  ip: string
  share?: string
  username?: string
  password?: string
}

export type NasPeer = { clientId?: string; local?: boolean; via?: 'dc' | 'signal' }

export interface NasStatus {
  ok: boolean
  code?: string
  error?: string
  lanAccess?: boolean
  subnets?: NasSubnet[]
}

export interface ScannedPortService {
  port: number
  host: string
  pid: number
  processName: string
  protocol: 'http' | 'tcp'
  tag: string
  title?: string
  statusCode?: number
  suggestedName: string
}

export interface PeerEndpointItem {
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  wsUrl: string
  dnsName?: string
  meshProvider?: 'tailscale' | 'generic'
  updatedAt?: number
}

export interface KnownPeerEndpointRecord {
  publicKeyHex: string
  fingerprint: string
  workspaceId: string
  name: string
  os: string
  clientId: string
  source: string
  updatedAt: number
  endpoints: PeerEndpointItem[]
}

export interface TailscalePeerNode {
  id: string
  hostName: string
  dnsName: string
  tailscaleIps: string[]
  ipv4: string
  ipv6: string
  os: string
  online: boolean
  active: boolean
  curAddr: string
  relay: string
  lastSeen: string
  wsUrl: string
  polarisHealthUrl: string
  polarisReachable?: boolean
  polarisRttMs?: number
  polarisName?: string
  polarisFingerprint?: string
  polarisWorkspaceId?: string
  polarisClientId?: string
}

export interface TailscaleStatusResult {
  ok: boolean
  installed?: boolean
  backendState: string
  running: boolean
  tailnetName: string
  magicDnsSuffix: string
  self: TailscalePeerNode | null
  peers: TailscalePeerNode[]
  error?: string
}

export interface DirectEndpointProbeResult {
  wsUrl: string
  healthUrl: string
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  meshProvider?: 'tailscale' | 'generic'
  dnsName?: string
  rankIndex: number
  reachable: boolean
  rttMs: number | null
  hostPeer?: {
    clientId?: string
    name?: string
    publicKeyHex?: string
    fingerprint?: string
    workspaceId?: string
  }
}

export interface EasyRemoteNativeBridge {
  isElectron: boolean
  platform: string
  getSystemInfo: () => Promise<NativeSystemInfo>
  getSystemMetrics: () => Promise<Record<string, any>>
  getDiagnostics: () => Promise<Record<string, any>>
  loadConfig: () => Promise<{ ok: boolean; config: Record<string, any> }>
  saveConfig: (patch: Record<string, any>) => Promise<{ ok: boolean; config: Record<string, any> }>
  syncRelayToken?: (opts?: { force?: boolean; sshHost?: string }) => Promise<{ ok: boolean; token?: string; source?: string; message?: string }>
  getDevicePrefs: (deviceKey?: string) => Promise<{ ok: boolean; preferences: any }>
  setDevicePrefs: (deviceKey: string, prefs: Record<string, any>) => Promise<{ ok: boolean; preferences: any }>
  getStreamerPolicy: (opts?: Record<string, any>) => Promise<Record<string, any>>
  /** Zero-UDP detection (TUN proxy / Fake-IP). Older builds lack it: treat as 'uncertain'. */
  getUdpPolicy?: (opts?: { force?: boolean }) => Promise<{ detected: 'normal' | 'zero-udp' | 'uncertain'; reason: string; iface?: string; checkedAt?: number }>
  detectSystemProxy: () => Promise<{ ok: boolean; systemProxy: Record<string, any> }>
  testProxy: (params: { host: string; port: string | number }) => Promise<{ ok: boolean; latencyMs: number; message: string }>
  applyProxy: (settings: Record<string, any>) => Promise<{ ok: boolean; applied: Record<string, any> }>
  sendWol: (macAddress: string, broadcastAddress?: string) => Promise<{ ok: boolean }>
  probeBackboneNodes: (nodes: Array<Record<string, any>>) => Promise<Array<Record<string, any>>>
  probeStunServers?: (pool?: Array<Record<string, any>>) => Promise<{
    ok: boolean
    servers: Array<{
      id: string
      name: string
      region: string
      url: string
      ok: boolean
      rttMs: number
      selected?: boolean
      resolvedIp?: string
      error?: string
    }>
    recommendedUrls: string[]
  }>
  discoverLanSignaling?: (opts?: { accountId?: string; timeoutMs?: number }) => Promise<{
    ok: boolean
    servers: Array<{
      url: string
      host: string
      port: number
      hostname: string
      rttMs: number
      clients: number
      sameAccountMatch: boolean
      onlineAccounts?: string[]
      requiresAuth?: boolean
      isLocalHost?: boolean
    }>
  }>
  startNativeMediaStream: (opts: Record<string, any>) => Promise<{ ok: boolean; streamId?: string; error?: string; e2e?: number }>
  stopNativeMediaStream: (streamId: string) => Promise<{ ok: boolean }>
  requestNativeKeyframe: (streamId: string) => Promise<{ ok: boolean }>
  reconfigureNativeMediaStream?: (streamId: string, opts: { bitrate?: number; fps?: number; width?: number; height?: number; displayId?: number; showsCursor?: boolean }) => Promise<{ ok: boolean }>
  setCloseAction?: (action: 'hide' | 'quit') => Promise<{ ok: boolean }>
  setAutoStart?: (enabled: boolean) => Promise<{ ok: boolean }>
  openPath?: (dirPath: string) => Promise<{ ok: boolean; path?: string; error?: string }>
  launchApp?: (appName: string) => Promise<{ ok: boolean; error?: string }>
  powerAction?: (action: 'restart' | 'shutdown') => Promise<{ ok: boolean; error?: string }>
  onMediaPacket: (cb: (pkt: { streamId: string; packetType: number; codecId: number; timestampMs: number; base64?: string; bytes?: Uint8Array; framesSent?: number; status?: Record<string, any> }) => void) => () => void
  drawOverlay: (payload: { action: 'stroke' | 'clear' | 'close'; stroke?: { color: string; width: number; points: Array<{ nx: number; ny: number }> } }) => Promise<{ ok: boolean }>
  saveScreenshot: (payload: { fileName: string; base64: string; targetDir?: string }) => Promise<{ ok: boolean; path: string; sizeBytes: number }>
  setWindowFullscreen?: (fullscreen: boolean) => Promise<{ ok: boolean; fullscreen?: boolean }>
  setWindowAlwaysOnTop?: (enabled: boolean) => Promise<{ ok: boolean; alwaysOnTop?: boolean }>
  openDesktopWindow?: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
  }) => Promise<{ ok: boolean; reused?: boolean }>
  openPipWindow?: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
    aspectRatio?: number
  }) => Promise<{ ok: boolean; reused?: boolean }>
  setWindowOpacity?: (opacity: number) => Promise<{ ok: boolean; opacity?: number }>
  setWindowAspectRatio?: (ratio: number) => Promise<{ ok: boolean; ratio?: number }>
  setSystemHotkeyCapture?: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean; method?: string }>
  setDeviceUnlockPassword?: (deviceKey: string, password: string) => Promise<{ ok: boolean; hasPassword: boolean }>
  hasDeviceUnlockPassword?: (deviceKey: string) => Promise<{ ok: boolean; hasPassword: boolean }>
  promptTouchIdUnlock?: (deviceKey: string, reason?: string) => Promise<{ ok: boolean; password?: string; cancelled?: boolean; error?: string }>
  onFullscreenChanged?: (cb: (payload: { fullscreen: boolean }) => void) => () => void
  getCaptureSourceId: (targetDisplayId?: number) => Promise<{ ok: boolean; sourceId?: string; name?: string; displayId?: number; width?: number; height?: number; scaleFactor?: number; pixelWidth?: number; pixelHeight?: number; matchedTarget?: boolean; screenRecordingStatus?: string; error?: string }>
  captureDisplayFrame?: (opts?: { targetDisplayId?: number; maxEdge?: number; quality?: number }) => Promise<{ ok: boolean; dataUrl?: string; width?: number; height?: number; matchedTarget?: boolean; screenRecordingStatus?: string; error?: string }>
  selectCaptureDisplay: (index: number) => Promise<{ ok: boolean; selectedMonitorIndex: number }>
  injectInput: (cmd: Record<string, unknown>) => Promise<{ ok: boolean; trusted?: boolean; [k: string]: any }>
  setPrivacyScreen: (opts: { mode: string; screensaverPreset?: string; customWallpaper?: string }) => Promise<{ ok: boolean; active: boolean }>
  setPrivacyUnlockShortcut?: (shortcut: string) => Promise<{ ok: boolean; shortcut: string }>
  onPrivacyDismissed: (cb: (payload: { reason: string }) => void) => () => void
  setSystemMute: (muted: boolean) => Promise<{ ok: boolean; muted?: boolean }>
  /** mirrorHost (macOS): the physical displays mirror the new display, which becomes the main display and capture target. */
  createVirtualDisplay: (opts: { width: number; height: number; refreshRate?: number; hiDPI?: boolean; name?: string; mirrorHost?: boolean; extraModes?: Array<{ width: number; height: number }> }) => Promise<{ ok: boolean; displayId?: number; logicalWidth?: number; logicalHeight?: number; pixelWidth?: number; pixelHeight?: number; actualHiDPI?: boolean; mirrored?: boolean; mirrorError?: string; error?: string }>
  switchVirtualDisplayMode?: (opts: { displayId: number; width: number; height: number; hiDPI?: boolean; refreshRate?: number; extraModes?: Array<{ width: number; height: number }> }) => Promise<{ ok: boolean; ready?: boolean; displayId?: number; logicalWidth?: number; logicalHeight?: number; pixelWidth?: number; pixelHeight?: number; actualHiDPI?: boolean; mirrored?: boolean; mirrorError?: string; error?: string }>
  removeVirtualDisplay: (displayId?: number) => Promise<{ ok: boolean; virtualCount?: number }>
  onVirtualDisplayMetricsChanged?: (
    cb: (payload: {
      displayId: number
      logicalWidth: number
      logicalHeight: number
      pixelWidth: number
      pixelHeight: number
      scaleFactor: number
    }) => void
  ) => () => void
  clipboardRead: () => Promise<{ ok: boolean; text: string }>
  clipboardWrite: (text: string) => Promise<{ ok: boolean }>
  clipboardWriteImage?: (base64: string) => Promise<{ ok: boolean }>
  clipboardWriteFile?: (payload: { fileName: string; base64: string; targetDir?: string }) => Promise<{ ok: boolean; path?: string }>
  setClipboardSync: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean }>
  onClipboardChanged: (
    cb: (payload: {
      kind?: 'text' | 'image' | 'file' | 'file_ref'
      text?: string
      pngBase64?: string
      filePath?: string
      fileName?: string
      fileBase64?: string
      sizeBytes?: number
      hash: string
      ts: number
    }) => void
  ) => () => void
  openAccessibilitySettings: () => Promise<{ ok: boolean }>
  openScreenRecordingSettings: () => Promise<{ ok: boolean }>
  openInputMonitoringSettings?: () => Promise<{ ok: boolean }>
  openFullDiskAccessSettings?: () => Promise<{ ok: boolean }>
  revealAppInFinder?: () => Promise<{ ok: boolean; path?: string }>
  checkPrivacyPermissions?: () => Promise<PrivacyPermissionsReport>
  requestAllPrivacyPermissions?: () => Promise<{
    ok: boolean
    openedPane?: string | null
    appPath?: string
    permissions?: PrivacyPermissionsReport['permissions']
  }>
  fsList: (dirPath: string) => Promise<{ path: string; home: string; items: NativeFsEntry[] }>
  fsListRecursive?: (dirPath: string) => Promise<{
    ok: boolean
    root: string
    rootName: string
    files: Array<{ relPath: string; relSubdir: string; name: string; fullPath: string; sizeBytes: number }>
    emptyDirs: string[]
    truncated?: boolean
  }>
  fsMkdir: (parentDir: string, name: string) => Promise<{ ok: boolean; path: string }>
  fsRemove?: (targetPath: string) => Promise<{ ok: boolean; path: string }>
  fsRename?: (targetPath: string, newName: string) => Promise<{ ok: boolean; oldPath: string; newPath: string; name: string }>
  fsRead: (filePath: string, offset?: number, length?: number) => Promise<{ ok: boolean; name: string; sizeBytes: number; offset?: number; eof?: boolean; base64: string }>
  fsWrite: (targetDir: string, fileName: string, base64: string) => Promise<{ ok: boolean; path: string; sizeBytes: number }>
  fsTransferInit: (params: Record<string, any>) => Promise<Record<string, any>>
  fsTransferChunk: (params: Record<string, any>) => Promise<Record<string, any>>
  fsTransferComplete: (params: Record<string, any>) => Promise<Record<string, any>>
  recordingStart?: (params?: { fileName?: string; baseDir?: string }) => Promise<{ ok: boolean; recordingId?: string; path?: string; error?: string }>
  recordingAppend?: (params: { recordingId: string; base64: string }) => Promise<{ ok: boolean; bytesWritten?: number }>
  recordingFinish?: (params: { recordingId: string }) => Promise<{ ok: boolean; path?: string; sizeBytes?: number; error?: string }>
  termCheckEnv: () => Promise<{
    ok: boolean
    hasTmux: boolean
    hasPty?: boolean
    hasRustPty?: boolean
    rustPtyVersion?: string
    ptyBackend?: string
    tmuxVersion?: string
    defaultShell: string
  }>
  termList: () => Promise<{
    ok: boolean
    hasTmux: boolean
    hasPty?: boolean
    hasRustPty?: boolean
    rustPtyVersion?: string
    ptyBackend?: string
    tmuxVersion?: string
    sessions: Array<{
      id: string
      name: string
      isTmux: boolean
      isPty?: boolean
      windows?: number
      attached?: boolean
      cols?: number
      rows?: number
      cwd?: string
      shell?: string
      createdAt?: number
      lastActivityAt?: number
    }>
  }>
  termOpen: (
    termId: string,
    cwd?: string,
    name?: string,
    opts?: { cols?: number; rows?: number; useTmux?: boolean | 'auto'; attachExisting?: boolean }
  ) => Promise<{
    ok: boolean
    termId?: string
    name?: string
    shell: string
    cwd?: string
    cols?: number
    rows?: number
    hasTmux?: boolean
    isTmux?: boolean
    isPty?: boolean
    scrollback?: string
  }>
  termAttach: (
    termId: string,
    opts?: { cols?: number; rows?: number; replay?: boolean }
  ) => Promise<{
    ok: boolean
    termId?: string
    name?: string
    shell?: string
    cwd?: string
    cols?: number
    rows?: number
    isTmux?: boolean
    isPty?: boolean
    scrollback?: string
    error?: string
  }>
  termResize: (termId: string, cols: number, rows: number) => Promise<{ ok: boolean; cols?: number; rows?: number }>
  termRename: (termId: string, name: string) => Promise<{ ok: boolean; termId?: string; name?: string; error?: string }>
  termInput: (termId: string, data: string) => Promise<{ ok: boolean; error?: string }>
  termDetach: (termId: string) => Promise<{ ok: boolean }>
  termKill: (termId: string) => Promise<{ ok: boolean }>
  termClose: (termId: string, opts?: { detachOnly?: boolean }) => Promise<{ ok: boolean }>
  onTermOutput: (cb: (payload: { termId: string; data: string }) => void) => () => void
  onTermExit: (cb: (payload: { termId: string; code: number }) => void) => () => void
  openTerminalWindow: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
    sessionId?: string
  }) => Promise<{ ok: boolean; reused?: boolean }>
  chromeCheckEnv: () => Promise<{
    ok: boolean
    hasChrome: boolean
    chromePath?: string | null
    running: boolean
    port: number
    headless: boolean
    profileDir: string
    browserVersion?: string
    activeTargetId?: string | null
  }>
  chromeStart: (opts?: { headless?: boolean; port?: number; initialUrl?: string; restart?: boolean }) => Promise<{
    ok: boolean
    running?: boolean
    port?: number
    headless?: boolean
    browserVersion?: string
    tabs?: Array<{ id: string; title: string; url: string; faviconUrl?: string }>
    error?: string
  }>
  chromeStop: () => Promise<{ ok: boolean; running: boolean }>
  chromeListTabs: () => Promise<{ ok: boolean; tabs: Array<{ id: string; title: string; url: string; faviconUrl?: string }> }>
  chromeOpenTab: (url?: string) => Promise<{ ok: boolean; tab?: any; tabs?: any[]; error?: string }>
  chromeCloseTab: (targetId: string) => Promise<{ ok: boolean; tabs?: any[]; error?: string }>
  chromeAttachTab: (targetId: string, opts?: { width?: number; height?: number; quality?: number }) => Promise<{
    ok: boolean
    targetId?: string
    width?: number
    height?: number
    url?: string
    title?: string
    canGoBack?: boolean
    canGoForward?: boolean
    error?: string
  }>
  chromeDetachTab: () => Promise<{ ok: boolean }>
  chromeNavigate: (targetId: string, url: string) => Promise<{ ok: boolean; url?: string; error?: string }>
  chromeNavAction: (targetId: string, action: 'back' | 'forward' | 'reload' | 'stop' | 'screenshot') => Promise<{ ok: boolean; data?: string }>
  chromeResize: (targetId: string, width: number, height: number) => Promise<{ ok: boolean }>
  chromeInput: (targetId: string, ev: Record<string, any>) => Promise<{ ok: boolean }>
  chromeAckFrame?: (
    targetId: string,
    ack: { frameSeq: number; ts?: number }
  ) => Promise<{
    ok: boolean
    ackRttMs?: number
    lastRttMs?: number
    windowSize?: number
    inFlight?: number
    droppedFrames?: number
  }>
  onChromeFrame: (
    cb: (payload: {
      targetId: string
      data: string
      width: number
      height: number
      ts: number
      frameSeq?: number
      droppedFrames?: number
      windowSize?: number
      inFlight?: number
      ackRttMs?: number
    }) => void
  ) => () => void
  onChromeState: (cb: (payload: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void) => () => void
  onChromeStopped: (cb: (payload: { reason?: string; code?: number }) => void) => () => void
  openChromeWindow: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
  }) => Promise<{ ok: boolean; reused?: boolean }>
  portScan?: (opts?: { forceRefresh?: boolean }) => Promise<{
    ok: boolean
    platform?: string
    scannedAt?: number
    cached?: boolean
    services: ScannedPortService[]
    error?: string
  }>
  nasStatus?: () => Promise<NasStatus>
  nasSetLanAccess?: (enabled: boolean) => Promise<NasStatus>
  nasScanStart?: (opts: { subnetId?: string }, peer?: { clientId?: string; local?: boolean }) => Promise<NasScanJob>
  nasScanStatus?: (opts: { scanId: string }, peer?: { clientId?: string; local?: boolean }) => Promise<NasScanJob>
  nasScanCancel?: () => Promise<{ ok: boolean }>
  nasOpenUrl?: (url: string) => Promise<{ ok: boolean; error?: string }>
  nasOpenWindow?: (url: string, title?: string) => Promise<{ ok: boolean; error?: string }>
  nasDeepStart?: (opts: { ip: string; brand?: string }, peer?: { clientId?: string; local?: boolean }) => Promise<NasDeepJob>
  nasDeepStatus?: (opts: { jobId: string }, peer?: { clientId?: string; local?: boolean }) => Promise<NasDeepJob>
  nasDeepCancel?: () => Promise<{ ok: boolean }>
  nasListShares?: (opts: NasMountParams, peer?: NasPeer) => Promise<NasFileResult>
  nasMount?: (opts: NasMountParams, peer?: NasPeer) => Promise<NasFileResult>
  nasUnmount?: (opts: { mountId: string }, peer?: NasPeer) => Promise<NasFileResult>
  nasMounts?: (opts?: Record<string, never>, peer?: NasPeer) => Promise<NasFileResult>
  nasUnmountPeer?: (clientId: string) => Promise<{ ok: boolean }>
  nasOpenFolder?: (mountId: string) => Promise<{ ok: boolean; error?: string }>
  nasWake?: (
    opts: { mac: string; subnetId?: string },
    peer?: { clientId?: string; local?: boolean }
  ) => Promise<{ ok: boolean; code?: string; error?: string; sent?: string[] }>
  portStartLocal: (ruleId: string, localPort: number) => Promise<{ ok: boolean; localPort: number }>
  portAttachBinary?: (
    ruleId: string,
    connId: string,
    tunnelWsUrl: string,
    opts?: { e2eSessionId?: string; tunnelId?: string; peerClientId?: string }
  ) => Promise<{ ok: boolean; mode?: 'binary'; e2e?: number; error?: string }>
  portResumeLegacy?: (
    ruleId: string,
    connId: string
  ) => Promise<{ ok: boolean; mode?: 'legacy'; error?: string }>
  portStopLocal: (ruleId: string) => Promise<{ ok: boolean }>
  portWriteLocal: (ruleId: string, connId: string, base64: string) => Promise<{ ok: boolean }>
  portCloseLocal: (ruleId: string, connId: string) => Promise<{ ok: boolean }>
  onLocalPortConnect: (cb: (payload: { ruleId: string; connId: string }) => void) => () => void
  onLocalPortData: (cb: (payload: { ruleId: string; connId: string; base64: string }) => void) => () => void
  onLocalPortClosed: (cb: (payload: { ruleId: string; connId: string }) => void) => () => void
  onLocalPortStats?: (cb: (payload: { ruleId: string; bytes: number }) => void) => () => void
  remotePortOpen: (
    connId: string,
    host: string,
    port: number,
    opts?: { tunnelWsUrl?: string; signalUrl?: string; peer?: { clientId?: string }; e2eSessionId?: string; tunnelId?: string }
  ) => Promise<{ ok: boolean; mode?: 'binary' | 'json'; e2e?: number; code?: string; error?: string; fallbackReason?: string }>
  remotePortWrite: (connId: string, base64: string) => Promise<{ ok: boolean }>
  remotePortClose: (connId: string) => Promise<{ ok: boolean }>
  onRemotePortData: (cb: (payload: { connId: string; base64: string }) => void) => () => void
  onRemotePortClosed: (cb: (payload: { connId: string }) => void) => () => void
  setPreventSleep: (enabled: boolean) => Promise<{ ok: boolean; active: boolean }>
  lockScreen: () => Promise<{ ok: boolean }>
  getDaemonStatus?: () => Promise<{
    ok: boolean
    platform: string
    label: string
    plistPath: string
    installed: boolean
    running: boolean
    pid?: number | null
    lastExitCode?: number | null
  }>
  getLocalActionToken?: () => Promise<{ ok: boolean; token?: string; error?: string }>
  peerGetIdentity?: () => Promise<{
    ok: boolean
    publicKeyHex: string
    fingerprint: string
    directEndpoints?: DirectConnectEndpoint[]
    workspace?: WorkspaceCaSummary
    tailscale?: {
      installed: boolean
      running: boolean
      tailnetName: string
      ipv4: string
      dnsName: string
    }
  }>
  setHostInputPermission?: (permission: TrustPermission) => Promise<{ ok: boolean; permission: TrustPermission }>
  peerListTrusted?: () => Promise<{ ok: boolean; peers: TrustedPeerRecord[] }>
  peerTrust?: (peer: {
    publicKeyHex: string
    name?: string
    os?: string
    codeId?: string
    directUrl?: string
    runtime?: string
    permission?: TrustPermission
    source?: TrustSource
    remember?: boolean
    accountId?: string
  }) => Promise<{ ok: boolean; peer?: TrustedPeerRecord; peers: TrustedPeerRecord[] }>
  peerRevoke?: (publicKeyHex: string) => Promise<{ ok: boolean; removed?: boolean; peers: TrustedPeerRecord[] }>
  peerSignChallenge?: (payload: {
    sessionId: string
    fromClientId: string
    targetClientId: string
    timestampMs?: number
    /** Y1: also start the end-to-end handshake (adds peerAuth.e2e). */
    e2e?: boolean
  }) => Promise<{ ok: boolean } & PeerAuthProof>
  e2eHostAccept?: (req: {
    sessionId: string
    controllerClientId: string
    hostClientId: string
    peerAuth: PeerAuthProof | null
    requireBinding?: boolean
  }) => Promise<E2eResult & { hostAuth?: E2eHostAuth }>
  e2eControllerFinish?: (req: {
    sessionId: string
    hostAuth: E2eHostAuth | null
    expectedHostPub?: string
    requireBinding?: boolean
  }) => Promise<E2eResult & { hostPub?: string }>
  e2eBindSign?: (req: {
    sessionId: string
    role: E2eRole
    kind: 'offer' | 'answer'
    sdp: string
    peerSdp?: string
    iceRestart?: boolean
  }) => Promise<{ ok: boolean; bind: E2eSdpBinding | null }>
  e2eBindVerify?: (req: {
    sessionId: string
    role: E2eRole
    kind: 'offer' | 'answer'
    bind: E2eSdpBinding | null
    sdp: string
    localSdp?: string
    iceRestart?: boolean
  }) => Promise<{ ok: boolean; legacy?: boolean; reason?: string }>
  e2eCheckCertificate?: (req: {
    sessionId: string
    role: E2eRole
    remoteFps: string[]
  }) => Promise<{ ok: boolean; checked: boolean; reason?: string }>
  e2eKeys?: (req: {
    sessionId: string
    role: E2eRole
    purpose: 'tunnel' | 'seal'
    tunnelId?: string
  }) => Promise<{ ok: boolean; reason?: string; c2h?: E2eDirKeys | Uint8Array; h2c?: E2eDirKeys | Uint8Array }>
  e2eStatus?: (req: { sessionId: string; role: E2eRole }) => Promise<{
    bound: boolean
    level: E2eLevel
    peerPub?: string
    verificationCode?: string
  }>
  e2eEnd?: (req: { sessionId: string; role?: E2eRole }) => Promise<{ ok: boolean }>
  peerVerifyChallenge?: (payload: {
    peerAuth: PeerAuthProof
    sessionId: string
    fromClientId: string
    targetClientId: string
  }) => Promise<{
    ok: boolean
    trusted: boolean
    revoked?: boolean
    trustSource?: 'workspace-ca' | 'pairwise' | 'revoked' | 'none'
    permission?: TrustPermission
    source?: TrustSource
    workspaceId?: string
    fingerprint?: string
    reason?: string
    /** P6: the controller's account certificate verified against this device's own CA pin and account. */
    accountVerified?: boolean
    accountId?: string
    accountReason?: string
  }>
  deviceCertSignProof?: (req: {
    purpose: 'enroll' | 'approve' | 'revoke'
    accountId: string
    devicePublicKeyHex?: string
  }) => Promise<{ ok: boolean; proof?: DeviceProof; publicKeyHex?: string; error?: string }>
  deviceCertSave?: (doc: {
    cert: AccountDeviceCert
    ca: DeviceCaInfo
    origin: string
  }) => Promise<{ ok: boolean; reason?: string; accountId?: string; expiresAt?: number }>
  deviceCertGet?: () => Promise<{
    ok: boolean
    cert: AccountDeviceCert | null
    ca?: DeviceCaInfo
    origin?: string
    expiresAt?: number
    accountId?: string
  }>
  deviceCertClear?: () => Promise<{ ok: boolean }>
  deviceCertNoteRevoked?: (publicKeyHex: string) => Promise<{ ok: boolean }>
  peerCreateWorkspace?: (opts?: {
    workspaceName?: string
    deviceName?: string
    deviceOs?: string
  }) => Promise<{ ok: boolean; workspace?: WorkspaceCaSummary; error?: string }>
  peerIssueCert?: (opts: {
    devicePublicKeyHex: string
    deviceName?: string
    deviceOs?: string
    expiresAt?: number | null
  }) => Promise<{ ok: boolean; inviteBundle?: string; cert?: Record<string, any>; error?: string }>
  peerImportCert?: (bundle: string | Record<string, any>) => Promise<{
    ok: boolean
    workspace?: WorkspaceCaSummary
    error?: string
  }>
  peerRevokeWorkspaceDevice?: (publicKeyHex: string) => Promise<{
    ok: boolean
    workspace?: WorkspaceCaSummary
    crl?: Record<string, any>
    error?: string
  }>
  tailscaleGetStatus?: (opts?: {
    polarisPort?: number
    probePolaris?: boolean
    timeoutMs?: number
    probeTimeoutMs?: number
  }) => Promise<TailscaleStatusResult>
  peerRecordEndpoints?: (record: {
    publicKeyHex: string
    fingerprint?: string
    workspaceId?: string
    name?: string
    os?: string
    clientId?: string
    source?: string
    endpoints: Array<Partial<PeerEndpointItem>>
  }) => Promise<{ ok: boolean; record?: KnownPeerEndpointRecord | null; records?: KnownPeerEndpointRecord[]; error?: string }>
  peerListEndpoints?: (opts?: {
    workspaceId?: string
    publicKeyHex?: string
  }) => Promise<{ ok: boolean; records: KnownPeerEndpointRecord[]; error?: string }>
  directProbeEndpoints?: (
    endpoints: Array<Partial<PeerEndpointItem> | string>,
    opts?: { timeoutMs?: number; preferLanFirst?: boolean }
  ) => Promise<{
    ok: boolean
    results: DirectEndpointProbeResult[]
    fastest: DirectEndpointProbeResult | null
    error?: string
  }>
  updateGetState?: () => Promise<{ ok: boolean; update?: UpdateViewModel; error?: string }>
  updateCheck?: (opts?: { endpoint?: string; trigger?: 'manual' | 'launch' | 'timer' }) => Promise<{ ok: boolean; result?: string; update?: UpdateViewModel; error?: string }>
  updateDownload?: (opts?: Record<string, any>) => Promise<{ ok: boolean; dmgPath?: string; update?: UpdateViewModel; error?: string }>
  updateInstall?: (opts?: Record<string, any>) => Promise<{ ok: boolean; mode?: 'relaunch' | 'finder' | 'installer'; dmgPath?: string; version?: string; message?: string; error?: string }>
  updateOpenDmg?: () => Promise<{ ok: boolean; dmgPath?: string; error?: string }>
  onUpdateStateChanged?: (cb: (update: UpdateViewModel) => void) => () => void
  onAppPowerState?: (
    cb: (state: {
      lowPower: boolean
      hidden: boolean
      minimized: boolean
      screenLocked: boolean
      systemSuspended: boolean
    }) => void
  ) => () => void
  updateTrayStatus?: (status: {
    online?: boolean
    localId?: string
    activeControlledCount?: number
    activeControllingCount?: number
  }) => Promise<{ ok: boolean }>
  pluginList?: () => Promise<{ ok: boolean; userPluginsDir?: string; builtinPluginsDir?: string; plugins: any[] }>
  pluginCatalog?: (opts?: { registryUrl?: string; offlineOnly?: boolean }) => Promise<{
    ok: boolean
    registryUrl?: string
    remoteFetched?: boolean
    plugins: any[]
  }>
  pluginSetEnabled?: (pluginId: string, enabled: boolean, approvedPermissions?: string[]) => Promise<{ ok: boolean; plugin?: any; error?: string }>
  pluginSaveConfig?: (pluginId: string, configPatch: Record<string, any>) => Promise<{ ok: boolean; config?: Record<string, any>; plugin?: any; error?: string }>
  pluginHealth?: (pluginId: string) => Promise<{ ok: boolean; status?: string; summary?: string; error?: string }>
  pluginDiscover?: (pluginId: string) => Promise<{ ok: boolean; targets: any[]; screenCapturePreflight?: boolean; error?: string }>
  pluginLaunch?: (pluginId: string, params?: Record<string, any>) => Promise<{ ok: boolean; target?: any; cdpReady?: boolean; message?: string; error?: string }>
  pluginInstall?: (opts: { sourceType: 'local' | 'github' | 'scaffold'; source?: string; scaffoldSpec?: Record<string, any> }) => Promise<{ ok: boolean; plugin?: any; error?: string }>
  pluginUninstall?: (pluginId: string) => Promise<{ ok: boolean; error?: string }>
  pluginScaffold?: (spec: Record<string, any>) => Promise<{ ok: boolean; pluginDir?: string; plugin?: any; error?: string }>
  pluginReload?: (pluginId: string) => Promise<{ ok: boolean; plugin?: any; error?: string }>
  pluginLogs?: (pluginId: string) => Promise<{ ok: boolean; pluginId: string; logs: Array<{ ts: number; level: string; message: string }> }>
  pluginOpenDir?: (pluginId?: string) => Promise<{ ok: boolean; path?: string }>
  pluginSessionStart?: (pluginId: string, params: Record<string, any>) => Promise<{ ok: boolean; sessionId?: string; streamMode?: 'frames' | 'webview' | 'terminal'; url?: string; transport?: string; width?: number; height?: number; error?: string }>
  pluginSessionInput?: (sessionId: string, event: Record<string, any>) => Promise<{ ok: boolean; error?: string }>
  pluginSessionAction?: (sessionId: string, actionId: string, params?: Record<string, any>) => Promise<{ ok: boolean; error?: string }>
  pluginSessionResize?: (sessionId: string, width: number, height: number) => Promise<{ ok: boolean }>
  pluginSessionAck?: (sessionId: string, frameSeq: number) => Promise<{ ok: boolean }>
  pluginSessionStop?: (sessionId: string) => Promise<{ ok: boolean }>
  onPluginSessionFrame?: (cb: (payload: { pluginId?: string; sessionId: string; targetId?: string; dataUrl: string; width: number; height: number; frameSeq?: number; ts?: number }) => void) => () => void
  onPluginSessionTerminal?: (cb: (payload: { pluginId?: string; sessionId: string; data: string }) => void) => () => void
  onPluginSessionState?: (cb: (payload: Record<string, any>) => void) => () => void
  onPluginSessionStopped?: (cb: (payload: { pluginId?: string; sessionId: string; reason?: string }) => void) => () => void
  onPluginLog?: (cb: (payload: { pluginId: string; ts: number; level: string; message: string }) => void) => () => void
  lanHostStatus?: () => Promise<{
    ok: boolean
    running: boolean
    secondScreenHub?: boolean
    externalServerDetected?: boolean
    port: number
    discoveryPort: number
    allowLanDiscovery: boolean
    lanIps: string[]
    deviceName: string
    fingerprint: string
    clients: number
    error?: string
  }>
  lanSecondScreenSession?: (opts: {
    action: 'create' | 'delete'
    token?: string
    hostClientId?: string
    virtualDisplayId?: number
    width?: number
    height?: number
    fps?: number
    orientation?: 'landscape' | 'portrait'
  }) => Promise<{
    ok: boolean
    port?: number
    deleted?: boolean
    session?: {
      token: string
      /** Only from hubs without receiver trust; a P7 device endpoint attaches the host stream in-process. */
      hostKey?: string
      hostClientId: string
      virtualDisplayId: number
      width: number
      height: number
      fps: number
      /** No token in it on a P7 device endpoint: receivers pair with their own device key. */
      lanUrl: string
      receiverTrust?: number
    }
    error?: string
  }>
  /** P7: paired second-screen receivers (P-256 trust records) and the ones connected now. */
  lanSecondScreenReceivers?: () => Promise<SecondScreenReceiversState>
  lanSetLegacySecondScreen?: (enabled: boolean) => Promise<SecondScreenReceiversState>
  lanSearchTvs?: () => Promise<{ ok: boolean; error?: string; tvs: NearbyTv[] }>
  lanInviteTv?: (address: string) => Promise<{ ok: boolean; reason?: string }>
  /** D4b: allow ('control' | 'view') or stop (null) one paired TV from controlling this computer. */
  lanSetReceiverControl?: (
    publicKeyHex: string,
    mode: 'control' | 'view' | null
  ) => Promise<{ ok: true; peer: TrustedPeerRecord; peers: TrustedPeerRecord[] } | { ok: false; error: string }>
  tvControlState?: () => Promise<TvControlState>
  tvControlStop?: () => Promise<TvControlState>
  tvControlSetMode?: (mode: 'control' | 'view') => Promise<TvControlState>
  tvControlSetConfig?: (patch: { allowTvControl?: boolean; lockAfter?: boolean }) => Promise<TvControlState>
  onTvControlChanged?: (cb: (info: Omit<TvControlState, 'ok' | 'allowTvControl' | 'lockAfter'>) => void) => () => void
  lanSetDiscoverable?: (enabled: boolean) => Promise<{ ok: boolean; allowLanDiscovery: boolean }>
  lanCreatePairCode?: () => Promise<{
    ok: boolean
    code?: string
    expiresAt?: number
    hostIp?: string
    port?: number
    pairUri?: string
    error?: string
  }>
  lanClaimPairCode?: (opts: { input?: string; host?: string; port?: number; code?: string; deviceName?: string }) => Promise<{
    ok: boolean
    hostName?: string
    hostOs?: string
    hostPublicKeyHex?: string
    hostFingerprint?: string
    workspaceId?: string
    inviteBundle?: string
    peers?: TrustedPeerRecord[]
    workspace?: WorkspaceCaSummary
    error?: string
  }>
  lanUpdateMetadata?: (patch: {
    deviceName?: string
    accountId?: string
    workspaceId?: string
    allowLanDiscovery?: boolean
  }) => Promise<{ ok: boolean }>
  networkDiagnose?: (opts?: { signalingUrl?: string; customRelays?: any[] }) => Promise<{
    ok: boolean
    ts?: number
    hops?: Record<string, any>
  }>
  onLanPairCompleted?: (
    cb: (payload: { deviceName: string; publicKeyHex: string; fingerprint?: string; inviteBundle?: string }) => void
  ) => () => void
  /** D1b: this device's app as its own LAN hub's self peer. Main window only. */
  lanSelfAttach?: () => Promise<{
    ok: boolean
    attachId?: string
    port?: number
    lanIps?: string[]
    externalServerDetected?: boolean
    error?: string
  }>
  lanSelfSend?: (attachId: string, msg: Record<string, any>) => Promise<boolean>
  lanSelfDetach?: (attachId: string) => Promise<boolean>
  onLanSelfMessage?: (cb: (payload: { attachId: string; msg: Record<string, any> }) => void) => () => void
  onLanSelfClosed?: (cb: (payload: { attachId: string; reason: string }) => void) => () => void
}

declare global {
  interface Window {
    easyRemoteNative?: EasyRemoteNativeBridge
  }
}
