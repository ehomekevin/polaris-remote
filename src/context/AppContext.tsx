import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  AppSettings,
  ConnectStage,
  ControlledSessionBannerState,
  Device,
  DeviceOS,
  FavoriteAssistDevice,
  FileNode,
  IncomingSessionRequest,
  LanDiscoveredPeer,
  LiveStreamStats,
  NavTab,
  NetworkMode,
  PasteFileTransferState,
  PeerPoolEntrySummary,
  PluginSessionView,
  PortMappingRule,
  SavedNas,
  RemoteCursorShape,
  RemoteSessionConfig,
  SecondScreenReceiverDevice,
  SecondScreenPairRequest,
  SecondScreenReceiverSecurity,
  SecondScreenScaleMode,
  SecondScreenState,
  SettingCategory,
  ToastItem,
  TransferTask,
  VideoQuality,
} from '../types/remote'
import {
  DeviceIdentitySummary,
  DirectConnectEndpoint,
  E2eHostAuth,
  E2eLevel,
  E2eResult,
  E2eSdpBinding,
  E2eDirKeys,
  E2eRole,
  KnownPeerEndpointRecord,
  NativeDisplayMode,
  PeerAuthProof,
  PrivacyPermissionsReport,
  ScannedPortService,
  TailscaleStatusResult,
  TrustedPeerRecord,
  WorkspaceCaSummary,
} from '../types/native'
import {
  DEFAULT_SETTINGS,
  INITIAL_DEVICES,
  INITIAL_FAVORITES,
  INITIAL_LOCAL_FILES,
  INITIAL_PORT_MAPPINGS,
  INITIAL_REMOTE_FILES,
} from '../data/mockData'
import {
  detectPreferredNativeCodec,
  MediaPacketPayload,
  NativeAudioPlayer,
} from '../services/nativeMediaDecoder'
import { NativeMediaTransportClient } from '../services/nativeMediaTransport'
import { createOpenerWeb } from '../../shared/tunnelCryptoWeb.mjs'
import { signalSeal } from '../../shared/signalSeal.mjs'
import { normalizeDirectWsUrl, PeerTransportPool } from '../services/peerTransportPool'
import { RemotePeerSummary, SignalingAuthRejection, SignalingClient } from '../services/signalingClient'
import { IpcHubClient } from '../services/ipcHubClient'
import { RelayFramePayload, STREAMER_CHANNELS, WebRTCSessionManager, type SdpBindingHooks } from '../services/webrtcSession'
import {
  DEFAULT_LOCAL_HTTP_URL,
  DEFAULT_LOCAL_SIGNALING_URL,
  LEGACY_NODE_URL_SETS,
} from '../../shared/endpoints.mjs'
import { computeVisualVerifyCode, parseDirectConnectUri } from '../../shared/directConnect.mjs'
import { buildWorkspaceRendezvousUrl } from '../../shared/tailscale.mjs'
import {
  isControlAllowed,
  isRpcAllowed,
  minPermission,
  normalizePermission,
  permissionForMode,
} from '../../shared/trustPermission.mjs'
import { toRtcIceServers } from '../../shared/customRelayParser.mjs'
import { stripWsAuthUrl } from '../../shared/wsAuth.mjs'
import {
  computeMobileControllerDisplaySpec,
  isMobileViewport,
  pickClosestDisplayMode,
} from '../../shared/mobileResolution.mjs'
import { API_PATHS, RPC_ACTIONS } from '../../shared/protocol.mjs'
import {
  canTransitionTransferStatus,
  createRemoteSessionStateMachine,
  REMOTE_SESSION_STATES,
  TRANSFER_TERMINAL_STATES,
  type RemoteSessionState,
} from '../../shared/stateMachines.mjs'
import { ControllerSessionPool } from '../../shared/sessionPool.mjs'
import { wakeOnLanDevice as apiWakeOnLanDevice } from '../services/apiClient'
import { createHostRpcHandler, createLocalActionHandler, type HostRpcVia } from './hostRpcHandler'
import { useAuthController } from './useAuthController'
import {
  useDeviceEnrollment,
  type DeviceEnrollmentState,
  type PendingDeviceApproval,
} from './useDeviceEnrollment'
import type { DeviceKeySummary } from '../services/apiClient'
import {
  computeVirtualDisplaySpec,
  useSecondScreenController,
} from './useSecondScreenController'
import { toElectronAccelerator } from '../utils/shortcutMatcher'

interface ControllerSlotRuntime {
  rtc: WebRTCSessionManager
  signalClient: SignalingClient
  directWsUrl?: string
  nativeMediaTransport: NativeMediaTransportClient | null
  liveMediaStream: MediaStream | null
  relayFrame: RelayFramePayload | null
  liveStats: LiveStreamStats | null
  connectionState: 'connecting' | 'connected' | 'disconnected' | 'failed'
  connectStage: ConnectStage
  connectStartedAt: number | null
  reconnectOverlay: { active: boolean; attempt: number; maxAttempts: number; message: string } | null
  remoteCursor: RemoteCursorShape | null
  remoteControlUntrusted: boolean
  remoteCaptureUntrusted: boolean
  remoteDisplayModes: NativeDisplayMode[]
  virtualDisplayId: number | null
  receivedNativeRoute: MediaPacketPayload['route'] | null
  pendingSession: { sessionId: string; remoteClientId: string } | null
  disposed: boolean
  hasFirstFrame: boolean
  enterWatchdogTimer: number | null
  keyframeKickTimers: number[]
}

function shouldCaptureHostCursor(
  sess: Pick<RemoteSessionConfig, 'mode' | 'mouseMode' | 'gameMouseMode'> | null | undefined
): boolean {
  if (!sess) return false
  if (sess.mode === 'view') return true
  if (sess.mouseMode === 'controlled' || sess.gameMouseMode) return true
  return false
}

export interface StandaloneDesktopTarget {
  deviceId?: string
  clientId?: string
  name: string
  ip?: string
  os?: string
  isLocal?: boolean
  signalUrl?: string
  pipMode?: boolean
}

const STORAGE_KEY = 'easyremote_state_v446'
const CLIENT_ID_KEY = 'easyremote_client_id_v1'

function getOrCreateClientId() {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY)
    if (existing) return existing
    const created = `er_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    localStorage.setItem(CLIENT_ID_KEY, created)
    return created
  } catch {
    return `er_${Date.now().toString(36)}`
  }
}

function getOrCreateCodeId(clientId: string) {
  let hash = 0
  for (let i = 0; i < clientId.length; i++) {
    hash = (hash * 31 + clientId.charCodeAt(i)) % 900000000
  }
  const num = String(100000000 + Math.abs(hash)).slice(0, 9)
  return num.replace(/(\d{3})(?=\d)/g, '$1 ')
}

function generateAssistCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let out = ''
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)]
  }
  return out
}

interface AppContextValue {
  clientId: string
  localCodeId: string
  isElectronRuntime: boolean
  accessibilityTrusted: boolean | null
  screenRecordingGranted: boolean | null
  refreshPrivacyPermissions: () => Promise<PrivacyPermissionsReport | null>
  signalingConnected: boolean
  /** The primary hub refused us with 4001: 'missing_credentials' means the user has to sign in. */
  signalingAuthRejected: SignalingAuthRejection | null
  signalingRttMs: number
  rttHistory: number[]
  lanIps: string[]
  liveMediaStream: MediaStream | null
  relayFrame: RelayFramePayload | null
  liveStats: LiveStreamStats | null
  connectionState: 'connecting' | 'connected' | 'disconnected' | 'failed'
  reconnectOverlay: { active: boolean; attempt: number; maxAttempts: number; message: string } | null
  reconnectActiveSession: () => void
  remoteCursor: RemoteCursorShape | null
  toggleNativeMediaEngine: (
    enabled: boolean,
    codec?: 'h264' | 'hevc',
    opts?: { colorMode?: 'normal' | 'trueColor'; hdrEnabled?: boolean }
  ) => Promise<void>
  toggleControllerMic: (enabled: boolean) => Promise<void>
  kickRemoteDevice: (clientId: string) => Promise<void>
  /** P6: this device's account certificate state, approvals waiting on this device, and the account's device keys. */
  deviceEnrollment: DeviceEnrollmentState
  pendingDeviceApprovals: PendingDeviceApproval[]
  accountDeviceKeys: DeviceKeySummary[]
  enrollDeviceWithPassword: (password: string) => Promise<void>
  retryDeviceEnrollment: () => Promise<void>
  /** A revoked device asks to join the account again (pending until approved, or the password). */
  reapplyDeviceEnrollment: () => Promise<void>
  approveAccountDevice: (publicKeyHex: string) => Promise<boolean>
  revokeAccountDevice: (publicKeyHex: string) => Promise<boolean>
  dismissPendingDeviceApproval: (publicKeyHex: string) => void
  refreshAccountDeviceKeys: () => Promise<void>
  remoteControlUntrusted: boolean
  dismissRemoteUntrusted: () => void
  remoteCaptureUntrusted: boolean
  dismissRemoteCaptureUntrusted: () => void
  remoteDisplayModes: NativeDisplayMode[]
  reconfigureRemoteStream: (opts: {
    width?: number
    height?: number
    fps?: number
    maxBitrateMbps?: number
    quality?: VideoQuality
    followHost?: boolean
    switchHostDisplay?: boolean
    useMobileVirtualDisplay?: boolean
    hiDPI?: boolean
  }) => Promise<void>
  switchTransportMode: (highSpeedTransit: boolean) => void
  toggleHostPrivacyScreen: (
    mode: RemoteSessionConfig['privacyMode'],
    screensaverPreset?: string,
    customWallpaper?: string
  ) => void
  toggleHostMute: (muted: boolean) => void
  createRemoteVirtualDisplay: (opts?: { width?: number; height?: number; refreshRate?: number }) => Promise<{ ok: boolean; displayId?: number; error?: string }>
  removeRemoteVirtualDisplay: (displayId?: number) => Promise<{ ok: boolean }>
  sendTransferTaskControl: (action: 'update' | 'upsert', task: TransferTask) => void
  subscribeNativeMediaPackets: (cb: (pkt: MediaPacketPayload) => void) => () => void
  sendAnnotationStroke: (stroke: { color: string; width: number; points: Array<{ nx: number; ny: number }> }) => void
  clearAnnotations: () => void
  switchRemoteDisplay: (monitorIndex: number) => void
  getSignalingHttpUrl: () => string
  requestRemoteOpenAccessibility: () => Promise<void>
  requestRemoteOpenScreenRecording: () => Promise<void>
  incomingRequest: IncomingSessionRequest | null
  respondIncomingRequest: (accept: boolean, opts?: { trustPeer?: boolean }) => Promise<void>
  deviceIdentity: DeviceIdentitySummary | null
  directEndpoints: DirectConnectEndpoint[]
  workspaceCa: WorkspaceCaSummary | null
  trustedPeers: TrustedPeerRecord[]
  refreshPeerTrustState: () => Promise<void>
  createWorkspaceCa: (workspaceName?: string) => Promise<{ ok: boolean; error?: string }>
  issueWorkspaceCert: (params: {
    devicePublicKeyHex: string
    deviceName?: string
    deviceOs?: string
  }) => Promise<{ ok: boolean; inviteBundle?: string; error?: string }>
  importWorkspaceCert: (bundle: string) => Promise<{ ok: boolean; error?: string }>
  revokeWorkspaceDevice: (publicKeyHex: string) => Promise<{ ok: boolean; error?: string }>
  revokeTrustedPeer: (publicKeyHex: string) => Promise<void>
  /** D2a: how much a remembered device may do when it connects to this device. */
  setTrustedPeerPermission: (publicKeyHex: string, permission: 'full' | 'view') => Promise<void>
  /** D4b: allow a paired TV to watch ('view') or control ('control') this computer, or neither (null). */
  setTvControlGrant: (publicKeyHex: string, mode: 'control' | 'view' | null) => Promise<void>
  connectDirectUri: (raw: string) => Promise<boolean>
  tailscaleStatus: TailscaleStatusResult | null
  tailscaleLoading: boolean
  refreshTailscaleStatus: (opts?: { probePolaris?: boolean }) => Promise<TailscaleStatusResult | null>
  knownPeerEndpoints: KnownPeerEndpointRecord[]
  connectSmartPeer: (target: {
    publicKeyHex?: string
    directEndpoints?: Array<Record<string, any>>
    wsUrl?: string
    name?: string
    codeId?: string
  }) => Promise<boolean>
  connectWorkspaceBlindSignaling: (baseUrl: string) => Promise<boolean>
  lanHostStatus: {
    ok: boolean
    running: boolean
    externalServerDetected?: boolean
    port: number
    discoveryPort: number
    allowLanDiscovery: boolean
    lanIps: string[]
    deviceName: string
    fingerprint: string
    clients: number
  } | null
  lanPeers: LanDiscoveredPeer[]
  lanScanning: boolean
  scanLanPeers: (opts?: { silent?: boolean }) => Promise<LanDiscoveredPeer[]>
  setLanDiscoverable: (enabled: boolean) => Promise<void>
  connectLanPeer: (peer: LanDiscoveredPeer) => Promise<boolean>
  switchNetworkMode: (mode: NetworkMode, extraPatch?: Partial<AppSettings>) => void
  createLanPairCode: () => Promise<{
    ok: boolean
    code?: string
    expiresAt?: number
    hostIp?: string
    port?: number
    pairUri?: string
    error?: string
  }>
  claimLanPairCode: (opts: { input?: string; host?: string; port?: number; code?: string }) => Promise<{
    ok: boolean
    hostName?: string
    error?: string
  }>
  runFullNetworkDiagnostics: () => Promise<{ ok: boolean; ts?: number; hops?: Record<string, any> } | null>
  activeControlledSession: ControlledSessionBannerState | null
  controlledSessions: ControlledSessionBannerState[]
  disconnectControlledSession: (sessionId?: string) => void
  disconnectAllControlledSessions: () => void
  connectStage: ConnectStage
  connectStartedAt: number | null
  markFirstFrameRendered: () => void
  pasteFileTransfer: PasteFileTransferState | null
  updatePasteFileTransfer: (next: PasteFileTransferState | null) => void
  dismissPasteFileTransfer: () => void
  loginAccount: (profile: {
    identifier?: string
    accountId?: string
    email?: string
    phone?: string
    registerType?: 'email' | 'phone'
    nickname?: string
    password?: string
    mode?: 'login' | 'register'
  }) => Promise<boolean>
  logoutAccount: () => void
  sendControlInput: (payload: Record<string, unknown>) => void
  requestRemoteRpc: <T = any>(
    toClientId: string,
    action: string,
    payload?: Record<string, any>
  ) => Promise<T>
  requestDeviceRpc: <T = any>(
    device: Device,
    action: string,
    payload?: Record<string, any>
  ) => Promise<T>
  peerPoolEntries: PeerPoolEntrySummary[]
  subscribeRemoteTermOutput: (cb: (payload: { termId: string; data: string }) => void) => () => void
  subscribeRemoteTermExit: (cb: (payload: { termId: string; code: number }) => void) => () => void
  chromeDeviceId: string | null
  openChrome: (deviceId: string) => void
  closeChrome: () => void
  subscribeRemoteChromeFrame: (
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
  subscribeRemoteChromeState: (
    cb: (payload: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void
  ) => () => void
  subscribeRemoteChromeStopped: (cb: (payload: { reason?: string; code?: number }) => void) => () => void
  pluginTargetDeviceId: string | null
  preferredPluginId: string | null
  openPluginsForDevice: (deviceId: string, pluginId?: string) => void
  activePluginSession: PluginSessionView | null
  openPluginSession: (session: PluginSessionView) => void
  closePluginSession: () => Promise<void>
  subscribeRemotePluginFrame: (
    cb: (payload: {
      pluginId?: string
      sessionId: string
      targetId?: string
      dataUrl: string
      width: number
      height: number
      frameSeq?: number
      ts?: number
    }) => void
  ) => () => void
  subscribeRemotePluginTerminal: (
    cb: (payload: { pluginId?: string; sessionId: string; data: string }) => void
  ) => () => void
  subscribeRemotePluginState: (
    cb: (payload: { pluginId?: string; sessionId: string; [key: string]: any }) => void
  ) => () => void
  subscribeRemotePluginStopped: (
    cb: (payload: { pluginId?: string; sessionId: string; reason?: string }) => void
  ) => () => void
  cdpTunnels: Record<string, { ruleId: string; localPort: number; remotePort: number; targetClientId: string }>
  startCdpTunnel: (deviceId: string, localPort?: number, remotePort?: number) => Promise<{ ok: boolean; localPort?: number; error?: string }>
  stopCdpTunnel: (deviceId: string) => Promise<{ ok: boolean }>
  signalingUrl: string
  activeTab: NavTab
  setActiveTab: (tab: NavTab) => void
  devices: Device[]
  /** `devices` plus the peer of any open session, so tool panels work for partner/direct sessions too. */
  findDevice: (deviceId: string | null | undefined) => Device | undefined
  deviceSnapshots: Record<string, string>
  refreshDeviceSnapshot: (deviceId: string) => Promise<string | null>
  selectedDeviceId: string
  setSelectedDeviceId: (id: string) => void
  selectedDevice: Device | undefined
  favorites: FavoriteAssistDevice[]
  settings: AppSettings
  updateSettings: (patch: Partial<AppSettings>) => void
  portMappings: PortMappingRule[]
  secondScreen: SecondScreenState
  setSecondScreen: React.Dispatch<React.SetStateAction<SecondScreenState>>
  connectSecondScreen: (targetId: string) => void
  disconnectSecondScreen: () => void
  decideSecondScreenPair: (pairId: string, approve: boolean) => void
  startWirelessSecondScreen: (opts?: {
    width?: number
    height?: number
    fps?: 60 | 120
    hiDPI?: boolean
    codec?: 'jpeg' | 'h264'
    resolutionMode?: 'auto' | 'manual'
    scaleMode?: SecondScreenScaleMode
  }) => Promise<void>
  stopWirelessSecondScreen: () => Promise<void>
  flipSecondScreenOrientation: () => Promise<void>
  setSecondScreenScaleMode: (mode: SecondScreenScaleMode) => Promise<void>
  activeSession: RemoteSessionConfig | null
  openSessions: RemoteSessionConfig[]
  startSession: (
    device: Device,
    options?: { mode?: 'control' | 'view'; launchAppId?: string; launchAppName?: string; isPartnerAssist?: boolean }
  ) => void
  connectByAssistCode: (codeId: string, assistCode: string, remark?: string) => Promise<boolean>
  switchActiveSession: (sessionId: string) => void
  updateSession: (patch: Partial<RemoteSessionConfig>) => void
  closeSession: () => void
  closeSessionById: (sessionId: string) => void
  minimizeSession: () => void
  restoreSession: () => void
  renameDevice: (deviceId: string, newName: string) => void
  deleteDevice: (deviceId: string) => void
  wakeOnLanDevice: (deviceId: string) => void
  wakingDeviceIds: string[]
  takeoverDevice: (deviceId: string) => void
  restartOrShutdownDevice: (deviceId: string, action: 'restart' | 'shutdown') => void
  togglePinQuickApp: (deviceId: string, appId: string) => void
  addQuickApp: (deviceId: string, name: string, category: string) => void
  addFavorite: (fav: Omit<FavoriteAssistDevice, 'id' | 'online' | 'os' | 'lastConnected'>) => void
  updateFavorite: (id: string, patch: Partial<FavoriteAssistDevice>) => void
  deleteFavorite: (id: string) => void
  localAllowAssist: boolean
  setLocalAllowAssist: (allow: boolean) => void
  localAssistCode: string
  refreshLocalAssistCode: () => void
  fileTransferDeviceId: string | null
  /** Where the remote pane starts (NAS P2: a mounted share) instead of the remote home directory. */
  fileTransferStart: { remoteDir: string; label: string } | null
  openFileTransfer: (deviceId: string, opts?: { remoteDir?: string; label?: string }) => void
  closeFileTransfer: () => void
  localFiles: FileNode[]
  remoteFiles: FileNode[]
  setLocalFiles: React.Dispatch<React.SetStateAction<FileNode[]>>
  setRemoteFiles: React.Dispatch<React.SetStateAction<FileNode[]>>
  transferTasks: TransferTask[]
  enqueueTransfer: (
    fileName: string,
    direction: 'upload' | 'download',
    sizeBytes: number,
    targetPath: string,
    instantDone?: boolean,
    opts?: { id?: string; isFolder?: boolean; isRealTransfer?: boolean }
  ) => string
  updateTransferTask: (taskId: string, patch: Partial<TransferTask>) => void
  pauseTransfer: (taskId: string) => void
  resumeTransfer: (taskId: string) => void
  cancelTransfer: (taskId: string) => void
  getTransferStatus: (taskId: string) => TransferTask['status']
  clearCompletedTransfers: () => void
  openDesktopInNewWindow: (device: Device) => Promise<void>
  openPipWindow: (device: Device, opts?: { aspectRatio?: number }) => Promise<void>
  terminalDeviceId: string | null
  openTerminal: (deviceId: string) => void
  closeTerminal: () => void
  portMappingDeviceId: string | null
  openPortMapping: (deviceId: string) => void
  closePortMapping: () => void
  /** NAS control (P1): the device whose LAN the NAS panel is working on. */
  nasDeviceId: string | null
  openNas: (deviceId: string) => void
  closeNas: () => void
  nasRequest: <T = any>(deviceId: string, action: string, payload?: Record<string, any>) => Promise<T>
  openNasAdmin: (
    deviceId: string,
    target: { ip: string; port: number; tls: boolean; name: string }
  ) => Promise<{ ok: boolean; error?: string }>
  saveNas: (entry: Omit<SavedNas, 'id' | 'savedAt'>, opts?: { silent?: boolean }) => void
  removeSavedNas: (id: string) => void
  addPortMapping: (
    rule: Omit<PortMappingRule, 'id' | 'bytesTransferred'>
  ) => Promise<{ ok: boolean; ruleId?: string; localPort?: number; error?: string; code?: string }>
  togglePortMapping: (id: string) => Promise<void>
  deletePortMapping: (id: string) => void
  scanDevicePorts: (
    deviceId: string,
    opts?: { forceRefresh?: boolean }
  ) => Promise<{
    ok: boolean
    platform?: string
    scannedAt?: number
    cached?: boolean
    services: ScannedPortService[]
    error?: string
  }>
  settingsOpen: boolean
  settingsCategory: SettingCategory
  openSettings: (category?: SettingCategory) => void
  closeSettings: () => void
  serverStatus: 'connected' | 'reconnecting'
  reconnectServer: () => void
  discoverLanSignaling: (opts?: { autoSwitch?: boolean; silent?: boolean }) => Promise<any>
  stunProbeResults: Array<Record<string, any>>
  probeAndSelectBestStun: (silent?: boolean) => Promise<any>
  toasts: ToastItem[]
  pushToast: (type: ToastItem['type'], message: string) => void
  dismissToast: (id: string) => void
}

function classifyFileWriteError(err: unknown): string {
  const msg = String((err as any)?.message || err || '')
  if (/ENOSPC|no space|disk full/i.test(msg)) {
    return '目标磁盘空间不足，请清理磁盘空间后重试'
  }
  if (/EACCES|EPERM|permission denied/i.test(msg)) {
    return '目标目录无写入权限，请在隐私权限中检查完全磁盘访问'
  }
  return msg || '文件写入失败'
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)))
  }
  return btoa(bin)
}

function detectMobileController(): boolean {
  if (typeof window === 'undefined') return false
  const vw = Number(window.visualViewport?.width || window.innerWidth || 0)
  const vh = Number(window.visualViewport?.height || window.innerHeight || 0)
  const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
  return isMobileViewport(vw, vh, coarse)
}

function getPhysicalCaptureSize(fallbackW = 3840, fallbackH = 2160): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: fallbackW, height: fallbackH }
  const dpr = Math.max(1, Number(window.devicePixelRatio || 1))
  const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
  const vvW = Number(window.visualViewport?.width || window.innerWidth || 0)
  const vvH = Number(window.visualViewport?.height || window.innerHeight || 0)
  const mobile = isMobileViewport(vvW, vvH, coarse)
  const lw = mobile && vvW > 0 ? vvW : Number(window.screen?.width || vvW || 1920)
  const lh = mobile && vvH > 0 ? vvH : Number(window.screen?.height || vvH || 1080)
  const spec = computeMobileControllerDisplaySpec({
    cssWidth: lw,
    cssHeight: lh,
    dpr,
    hiDPI: true,
    coarsePointer: coarse,
  })
  return {
    width: spec.pixelWidth > 0 ? spec.pixelWidth : fallbackW,
    height: spec.pixelHeight > 0 ? spec.pixelHeight : fallbackH,
  }
}

function isRemoteCloudUrl(url: string) {
  const raw = String(url || '').trim()
  if (!raw) return false
  if (/^wss:\/\//i.test(raw)) return true
  try {
    const h = new URL(raw).hostname.toLowerCase()
    return Boolean(h && h !== 'localhost' && h !== '127.0.0.1' && h !== '::1')
  } catch {
    return false
  }
}

function normalizeHubUrl(url?: string) {
  const raw = String(url || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    u.search = ''
    u.hash = ''
    return u.toString().replace(/\/$/, '').toLowerCase()
  } catch {
    return raw.replace(/\/$/, '').toLowerCase()
  }
}

function isPrivateOrLoopbackHubHost(url: string) {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost')) return true
    if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true
    if (h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true
    return false
  } catch {
    return true
  }
}

/**
 * An "authority" hub is the cloud or self-hosted signaling server the user configured. Only an authority hub's
 * account claims (sameAccount / autoAccept / verified accountId) are honoured by the controlled endpoint.
 * LAN peer hubs (another device's LocalLanHost), direct-connect targets and discovered LAN nodes never are.
 */
function isAuthoritySignalingUrl(url: string, s: AppSettings): boolean {
  const target = normalizeHubUrl(url)
  if (!target) return false
  const mode = s.networkMode || 'cloud'
  if (mode !== 'cloud' && mode !== 'self-hosted') return false
  if (target === normalizeHubUrl(s.directConnectSignalingUrl)) return false
  const nodes = s.backboneNodes || []
  if (nodes.some((n) => (n.kind === 'lan' || n.id === 'node-lan') && normalizeHubUrl(n.url) === target)) return false
  const explicit = new Set(
    [
      s.cloudSignalingUrl,
      mode === 'self-hosted' ? s.selfHostedSignalingUrl : '',
      ...nodes.filter((n) => n.kind !== 'lan' && n.id !== 'node-lan').map((n) => n.url),
    ]
      .map((u) => normalizeHubUrl(u))
      .filter(Boolean)
  )
  if (explicit.has(target)) return true
  return isRemoteCloudUrl(url) && !isPrivateOrLoopbackHubHost(url)
}

function hubOriginKey(url?: string) {
  try {
    const u = new URL(String(url || '').trim())
    const secure = u.protocol === 'wss:' || u.protocol === 'https:'
    const port = u.port || (secure ? '443' : '80')
    return `${secure ? 's' : 'p'}://${u.hostname.toLowerCase()}:${port}`
  } catch {
    return ''
  }
}

/** True when `url` (any path, e.g. a tunnel endpoint) is served by one of the user's authority hubs. */
function isAuthorityHubOrigin(url: string, s: AppSettings): boolean {
  const key = hubOriginKey(url)
  if (!key) return false
  const hubs = [
    s.signalingUrl,
    s.cloudSignalingUrl,
    s.selfHostedSignalingUrl,
    ...(s.backboneNodes || []).map((n) => n.url),
  ]
  return hubs.some((hub) => Boolean(hub) && hubOriginKey(hub) === key && isAuthoritySignalingUrl(hub || "", s))
}

/**
 * Credentials a pop-out window (terminal / Chrome) may present to `url`, read from the main window's saved
 * settings (same origin, same localStorage). Only the user's authority hub gets any; every other hub gets none.
 */
export function resolveStoredHubCredentials(url: string): { authority: boolean; hubToken: string; accountToken: string } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const saved = raw ? JSON.parse(raw) : null
    const s = normalizeBackboneSettings({ ...DEFAULT_SETTINGS, ...(saved?.settings ?? {}) })
    if (!isAuthoritySignalingUrl(url, s)) return { authority: false, hubToken: '', accountToken: '' }
    return {
      authority: true,
      hubToken: s.signalingToken || '',
      accountToken: s.account?.loggedIn ? s.account.token || '' : '',
    }
  } catch {
    return { authority: false, hubToken: '', accountToken: '' }
  }
}

function hubHttpBase(url: string) {
  return String(url || '')
    .trim()
    .replace(/^wss:/i, 'https:')
    .replace(/^ws:/i, 'http:')
    .replace(/\/ws\/?$/i, '')
    .replace(/\/+$/, '')
}

/**
 * Where TURN credentials come from (D3): the authority hub the user configured, else a non-LAN backbone node.
 * Never a LAN hub, a direct-connect target or a peer device, so no peer can hand us a relay or see our token.
 */
function resolveAuthorityIceEndpoint(
  s: AppSettings
): { httpBase: string; relayTok: string; accTok: string } | null {
  const accTokRaw = s.account?.loggedIn ? s.account.token || '' : ''
  if (s.signalingUrl && isAuthoritySignalingUrl(s.signalingUrl, s)) {
    const httpBase = hubHttpBase(s.signalingUrl)
    if (httpBase) return { httpBase, relayTok: s.signalingToken || '', accTok: accTokRaw }
  }
  const relayNode =
    s.backboneNodes?.find((n) => n.kind === 'aliyun' && n.url) ||
    s.backboneNodes?.find((n) => n.kind !== 'lan' && n.id !== 'node-lan' && n.url)
  if (!relayNode?.url) return null
  const httpBase = hubHttpBase(relayNode.url)
  if (!httpBase) return null
  const authority = isAuthoritySignalingUrl(relayNode.url, s)
  return {
    httpBase,
    relayTok: relayNode.authToken || (authority ? s.signalingToken || '' : ''),
    accTok: authority ? accTokRaw : '',
  }
}

/** The hub that serves /api/v1/tunnel-ws (D3a): the authority hub, else a non-LAN backbone node; never a LAN endpoint. */
function resolveAuthorityTunnelBase(s: AppSettings): string {
  if (s.signalingUrl && isAuthoritySignalingUrl(s.signalingUrl, s)) return s.signalingUrl
  const node =
    s.backboneNodes?.find((n) => n.kind === 'aliyun' && n.url && isAuthoritySignalingUrl(n.url, s)) ||
    s.backboneNodes?.find((n) => n.kind !== 'lan' && n.id !== 'node-lan' && n.url && isAuthoritySignalingUrl(n.url, s))
  return node?.url || ''
}

function applyRtcPathPolicy(rtc: WebRTCSessionManager, s: AppSettings) {
  rtc.setMediaPathPolicy({ udpPolicyOverride: s.udpPolicyOverride, turnRelayEnabled: s.turnRelayEnabled })
}

/** RPC actions a not-yet-authorized peer may call (read-only, pre-accept UI hints). */
const PRE_SESSION_READONLY_RPC = new Set<string>([RPC_ACTIONS.LIST_DISPLAY_MODES])

function getWebOriginDefaultSignalingUrl() {
  if (typeof window === 'undefined' || window.easyRemoteNative?.isElectron) return ''
  const host = String(window.location?.host || '').trim()
  const hostname = String(window.location?.hostname || '').trim().toLowerCase()
  const proto = String(window.location?.protocol || '').toLowerCase()
  if (!host || proto === 'file:' || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
    return ''
  }
  const wsProto = proto === 'https:' ? 'wss:' : 'ws:'
  return `${wsProto}//${host}/ws`
}

const AppContext = createContext<AppContextValue | null>(null)

function normalizeBackboneSettings(base: AppSettings): AppSettings {
  const defaultNodes = DEFAULT_SETTINGS.backboneNodes || []
  const defaultById = new Map(defaultNodes.map((node) => [node.id, node]))
  const legacyUrlSets: Record<string, Set<string>> = {
    'node-aliyun': new Set(LEGACY_NODE_URL_SETS['node-aliyun'] || []),
    'node-cf': new Set(LEGACY_NODE_URL_SETS['node-cf'] || []),
  }
  const sourceNodes = Array.isArray(base.backboneNodes) && base.backboneNodes.length > 0 ? base.backboneNodes : defaultNodes
  const migrated = sourceNodes
    .filter((n: any) => !(n?.id === 'node-cf' && legacyUrlSets['node-cf']?.has(n?.url)))
    .map((n: any) => {
      const def = defaultById.get(n?.id)
      const isLegacy =
        Boolean(def) &&
        (legacyUrlSets[n.id]?.has(n?.url) || String(n?.name || '').includes('示例'))
      if (isLegacy && def) {
        return { ...def, ...(n?.authToken ? { authToken: n.authToken } : {}) }
      }
      return n
    })
  const existingIds = new Set(migrated.map((n: any) => n?.id))
  for (const def of defaultNodes) {
    if (!existingIds.has(def.id)) migrated.push(def)
  }

  let signalingUrl = base.signalingUrl
  if (legacyUrlSets['node-aliyun'].has(signalingUrl) || legacyUrlSets['node-cf'].has(signalingUrl)) {
    signalingUrl = defaultById.get('node-aliyun')?.url || signalingUrl
  }

  return {
    ...base,
    backboneNodes: migrated,
    signalingUrl,
  }
}

/** RPCs whose payload carries a NAS password: P2P data channel only (see requestDeviceRpc). */
function isSecretRpc(action: string, payload: Record<string, any>): boolean {
  return (action === RPC_ACTIONS.NAS_MOUNT || action === RPC_ACTIONS.NAS_LIST_SHARES) && Boolean(payload?.password)
}

/** Y1 L2: offer/answer binding through the main process; null on runtimes without it (browser), keeping old behaviour. */
function makeSdpBindingHooks(onMismatch: (sessionId: string, reason: string) => void): SdpBindingHooks | null {
  const n = window.easyRemoteNative
  if (!n?.e2eBindSign || !n.e2eBindVerify) return null
  return {
    sign: async (req) => (await n.e2eBindSign!(req)).bind,
    verify: (req) => n.e2eBindVerify!({ ...req, bind: (req.bind as E2eSdpBinding) || null }),
    checkCertificate: n.e2eCheckCertificate ? (req) => n.e2eCheckCertificate!(req) : undefined,
    onMismatch,
  }
}

/** Y1: what to tell the user when end-to-end identity binding refuses a session (networking.md D7). */
export function e2eFailureMessage(reason?: string): string {
  switch (reason) {
    case 'e2e-downgrade':
      return '对方这次没有提供端到端身份证明，但它以前提供过，连接可能被篡改，已断开'
    case 'e2e-required':
      return '对方版本较旧，无法验证身份；本机设置要求端到端身份验证，已断开'
    case 'timestamp-expired':
      return '身份校验失败：两台设备的时间相差太大，请校准系统时间后重试'
    case 'unexpected-host-key':
      return '身份校验失败：应答的设备不是本机信任的那台，连接可能被中间人篡改，已断开'
    default:
      return '身份校验失败：对端的加密指纹与其设备密钥不符，连接可能被中间人篡改，已断开'
  }
}

export const AppProvider: React.FC<{
  children: React.ReactNode
  standaloneDesktop?: StandaloneDesktopTarget | null
}> = ({ children, standaloneDesktop = null }) => {
  const loadSaved = () => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }
  const saved = loadSaved()

  const clientId = useMemo(() => {
    if (standaloneDesktop) {
      return `er_deskwin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    }
    return getOrCreateClientId()
  }, [Boolean(standaloneDesktop)])
  const localCodeId = useMemo(() => getOrCreateCodeId(clientId), [clientId])
  const isElectronRuntime = Boolean(window.easyRemoteNative?.isElectron)

  const [activeTab, setActiveTab] = useState<NavTab>('all')
  const [staticDevices, setStaticDevices] = useState<Device[]>(() => {
    const raw: any[] = Array.isArray(saved?.devices) ? saved.devices : INITIAL_DEVICES
    const legacyDemoIds = new Set(['dev-win-4090', 'dev-linux-ws', 'dev-mac-render', 'dev-win-sleep'])
    const cleaned = raw.filter(
      (d) => d && d.category !== 'cloud' && !String(d.id || '').startsWith('cloud-') && !legacyDemoIds.has(d.id)
    )
    return cleaned.length > 0 ? cleaned : INITIAL_DEVICES
  })
  const [livePeers, setLivePeers] = useState<RemotePeerSummary[]>([])
  const [offlineBoundPeers, setOfflineBoundPeers] = useState<RemotePeerSummary[]>([])
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(
    saved?.selectedDeviceId ?? INITIAL_DEVICES[0]?.id ?? 'dev-local-mbp'
  )
  const [favorites, setFavorites] = useState<FavoriteAssistDevice[]>(() => {
    const legacyFavIds = new Set(['fav-1', 'fav-2', 'fav-3'])
    const raw: FavoriteAssistDevice[] = Array.isArray(saved?.favorites) ? saved.favorites : INITIAL_FAVORITES
    return raw.filter((f) => f && !legacyFavIds.has(f.id))
  })
  const [settings, setSettings] = useState<AppSettings>(() => {
    const querySignal = standaloneDesktop?.signalUrl || new URLSearchParams(window.location.search).get('signal')
    let cachedTheme: 'light' | 'dark' = 'light'
    try {
      const t = localStorage.getItem('easyremote_theme_v1')
      if (t === 'dark' || t === 'light') cachedTheme = t
    } catch {
      // ignore
    }
    const base: AppSettings = normalizeBackboneSettings({
      ...DEFAULT_SETTINGS,
      theme: cachedTheme,
      ...(saved?.settings ?? {}),
      account: {
        ...DEFAULT_SETTINGS.account,
        ...(saved?.settings?.account ?? {}),
      },
    })
    if (base.theme !== 'light' && base.theme !== 'dark') {
      base.theme = cachedTheme
    }
    const webOriginSignal = getWebOriginDefaultSignalingUrl()
    if (querySignal) {
      base.signalingUrl = querySignal
    } else if (webOriginSignal && (!saved?.settings?.signalingUrl || base.signalingUrl === DEFAULT_SETTINGS.signalingUrl)) {
      base.signalingUrl = webOriginSignal
    }
    base.clientSecurityLockUnlocked = base.clientSecurityLockEnabled ? false : true
    return base
  })

  useEffect(() => {
    const theme = settings.theme === 'dark' ? 'dark' : 'light'
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem('easyremote_theme_v1', theme)
    } catch {
      // ignore
    }
  }, [settings.theme])
  const [portMappings, setPortMappings] = useState<PortMappingRule[]>(() => {
    const legacyPmIds = new Set(['pm-1', 'pm-2', 'pm-3'])
    const raw: PortMappingRule[] = Array.isArray(saved?.portMappings) ? saved.portMappings : INITIAL_PORT_MAPPINGS
    return raw.filter((r) => r && !legacyPmIds.has(r.id))
  })
  const [secondScreen, setSecondScreen] = useState<SecondScreenState>({
    connectedTargetId: null,
    direction: 'landscape',
    frameRate: 60,
    position: 'right',
    connecting: false,
    resolutionMode: 'auto',
    scaleMode: 'large',
    hiDPI: true,
    codec: 'jpeg',
  })
  const [activeSession, setActiveSession] = useState<RemoteSessionConfig | null>(null)
  const [openSessions, setOpenSessions] = useState<RemoteSessionConfig[]>([])
  // The peer each controller session was started against. `devices` only lists same-account, workspace and
  // trusted peers (or everyone on a LAN primary hub), so a partner reached by assist code or direct address is
  // missing from it and every tool panel (files, terminal, Chrome, ports, NAS) found no device and rendered
  // nothing. The host still authorizes each RPC on its side; this only lets the controller UI find the peer.
  const [sessionPeerDevices, setSessionPeerDevices] = useState<Record<string, Device>>({})
  const rememberSessionPeer = useCallback((device: Device) => {
    setSessionPeerDevices((prev) => (prev[device.id] === device ? prev : { ...prev, [device.id]: device }))
  }, [])
  const [controlledSessions, setControlledSessions] = useState<ControlledSessionBannerState[]>([])
  // D4b: a TV controlling this computer comes from the main process (TV remote), not from signaling.
  const [tvControlled, setTvControlled] = useState<ControlledSessionBannerState | null>(null)
  const controlledSessionsView = useMemo(
    () => (tvControlled ? [...controlledSessions, tvControlled] : controlledSessions),
    [controlledSessions, tvControlled]
  )
  useEffect(() => {
    const native = window.easyRemoteNative
    if (!native?.tvControlState) return
    const apply = (info: { active: boolean; sid?: string; name?: string; mode?: 'control' | 'view'; startedAt?: number; fingerprint?: string }) => {
      setTvControlled(
        info?.active && info.sid
          ? {
              sessionId: `tv:${info.sid}`,
              fromClientId: '',
              fromName: info.name || '电视',
              mode: info.mode === 'view' ? 'view' : 'control',
              sameAccount: false,
              startedAt: info.startedAt || Date.now(),
              kind: 'tv',
              fingerprint: info.fingerprint,
            }
          : null
      )
    }
    let alive = true
    void native
      .tvControlState()
      .then((s) => alive && apply(s))
      .catch(() => {})
    const off = native.onTvControlChanged?.((info) => apply(info))
    return () => {
      alive = false
      off?.()
    }
  }, [])
  const activeControlledSession = controlledSessions[0] ?? null
  const [connectStage, setConnectStage] = useState<ConnectStage>('signaling')
  const [connectStartedAt, setConnectStartedAt] = useState<number | null>(null)
  const [pasteFileTransfer, setPasteFileTransfer] = useState<PasteFileTransferState | null>(null)
  const pasteDismissTimerRef = useRef<number | null>(null)
  const [liveMediaStream, setLiveMediaStream] = useState<MediaStream | null>(null)
  const [relayFrame, setRelayFrame] = useState<RelayFramePayload | null>(null)
  const [liveStats, setLiveStats] = useState<LiveStreamStats | null>(null)
  const [incomingRequest, setIncomingRequest] = useState<IncomingSessionRequest | null>(null)
  const [deviceIdentity, setDeviceIdentity] = useState<DeviceIdentitySummary | null>(null)
  const deviceIdentityRef = useRef<DeviceIdentitySummary | null>(null)
  deviceIdentityRef.current = deviceIdentity
  const [directEndpoints, setDirectEndpoints] = useState<DirectConnectEndpoint[]>([])
  const directEndpointsRef = useRef<DirectConnectEndpoint[]>([])
  directEndpointsRef.current = directEndpoints
  const [workspaceCa, setWorkspaceCa] = useState<WorkspaceCaSummary | null>(null)
  const workspaceCaRef = useRef<WorkspaceCaSummary | null>(null)
  workspaceCaRef.current = workspaceCa
  const [trustedPeers, setTrustedPeers] = useState<TrustedPeerRecord[]>([])
  const [tailscaleStatus, setTailscaleStatus] = useState<TailscaleStatusResult | null>(null)
  const [tailscaleLoading, setTailscaleLoading] = useState(false)
  const [lanHostStatus, setLanHostStatus] = useState<{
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
  } | null>(null)
  const [lanPeers, setLanPeers] = useState<LanDiscoveredPeer[]>([])
  const [lanScanning, setLanScanning] = useState(false)
  const [configLoaded, setConfigLoaded] = useState(() => !Boolean(window.easyRemoteNative?.isElectron))
  const [peerPoolEntries, setPeerPoolEntries] = useState<PeerPoolEntrySummary[]>([])
  const peerPoolRef = useRef<PeerTransportPool | null>(null)
  const lastFallbackIdrAtRef = useRef<number>(0)
  const controllerMsgHandlerRef = useRef<
    ((msg: Record<string, any>, sourceClient: SignalingClient) => Promise<boolean> | boolean) | null
  >(null)
  const pluginSessionSignalMapRef = useRef<Map<string, SignalingClient>>(new Map())
  const activeHostSignalClientRef = useRef<SignalingClient | null>(null)
  const activeHostRtcRef = useRef<WebRTCSessionManager | null>(null)
  const incomingHostSignalClientRef = useRef<SignalingClient | null>(null)
  const incomingHostRtcRef = useRef<WebRTCSessionManager | null>(null)
  const localRegisterPayloadRef = useRef<Record<string, any> | null>(null)
  /** This device's app on its own LAN hub, over IPC (D1b). */
  const lanSelfClientRef = useRef<IpcHubClient | null>(null)
  const [lanSelfClient, setLanSelfClient] = useState<IpcHubClient | null>(null)
  /** The real network signaling client; `signalingRef` points at lanSelfClient instead while it is held (own hub). */
  const primaryClientRef = useRef<SignalingClient | null>(null)
  /** True while the configured signaling URL is this device's own LAN hub: control traffic then goes over IPC. */
  const ownHubPrimaryRef = useRef(false)
  /** Resolves the signaling client the active second-screen session is bound to (own LAN hub or main signaling). */
  const secondScreenClientRef = useRef<(() => SignalingClient | null) | null>(null)
  /** Handler for hub-originated second_screen:* messages, shared by the main and the LAN loopback client. */
  const secondScreenHubHandlerRef = useRef<((msg: Record<string, any>, replyClient: SignalingClient) => Promise<void>) | null>(null)
  const hostRpcExecutorRef = useRef<
    | ((
        action: string,
        payload: Record<string, any>,
        fromClientId: string,
        reply: (ok: boolean, dataOrErr: any) => void,
        via?: HostRpcVia
      ) => void)
    | null
  >(null)
  const hostControlHandlerRef = useRef<((msg: Record<string, any>, fromClientId?: string) => void) | null>(null)
  const hostStopAuxLoopsRef = useRef<(() => void) | null>(null)
  const hostCursorStartRef = useRef<((peerClientId: string) => void) | null>(null)
  const teardownHostSessionRef = useRef<
    ((
      reason: 'remote_close' | 'peer_disconnect' | 'host_ice_disconnected' | 'local_disconnect' | 'takeover_handoff',
      opts?: { lockHost?: boolean; expectedSessionId?: string }
    ) => boolean) | null
  >(null)
  /** Y1: set once teardownControllerSlot exists; binding mismatches on a controller slot end it through here. */
  const e2eControllerMismatchRef = useRef<((sessionId: string, reason: string) => void) | null>(null)
  /** Y1: the host side of a binding mismatch (refuse and end the hosted session). */
  const e2eHostMismatchRef = useRef<((sessionId: string, reason: string) => void) | null>(null)
  const [knownPeerEndpoints, setKnownPeerEndpoints] = useState<KnownPeerEndpointRecord[]>([])
  const recordedEndpointHashRef = useRef<Map<string, string>>(new Map())
  const [accessibilityTrusted, setAccessibilityTrusted] = useState<boolean | null>(null)
  const accessibilityTrustedRef = useRef<boolean>(false)
  const [screenRecordingGranted, setScreenRecordingGranted] = useState<boolean | null>(null)
  const screenRecordingGrantedRef = useRef<boolean>(false)
  const lastPrivacyPollAtRef = useRef<number>(0)

  const refreshPrivacyPermissions = useCallback(async (): Promise<PrivacyPermissionsReport | null> => {
    if (!isElectronRuntime || !window.easyRemoteNative?.checkPrivacyPermissions) return null
    try {
      lastPrivacyPollAtRef.current = Date.now()
      const res = await window.easyRemoteNative.checkPrivacyPermissions()
      if (res?.ok && res.permissions) {
        const sr = res.permissions.screenRecording === 'granted'
        const ax = res.permissions.accessibility === 'granted'
        setScreenRecordingGranted(sr)
        screenRecordingGrantedRef.current = sr
        setAccessibilityTrusted(ax)
        accessibilityTrustedRef.current = ax
      }
      return res || null
    } catch {
      return null
    }
  }, [isElectronRuntime])

  useEffect(() => {
    if (!isElectronRuntime) return
    const onFocusOrVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (screenRecordingGrantedRef.current && accessibilityTrustedRef.current) return
      const now = Date.now()
      if (now - lastPrivacyPollAtRef.current < 10_000) return
      void refreshPrivacyPermissions()
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)
    return () => {
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
    }
  }, [isElectronRuntime, refreshPrivacyPermissions])
  const [remoteControlUntrusted, setRemoteControlUntrusted] = useState<boolean>(false)
  const [remoteCaptureUntrusted, setRemoteCaptureUntrusted] = useState<boolean>(false)
  const [remoteDisplayModes, setRemoteDisplayModes] = useState<NativeDisplayMode[]>([])
  const [localAbilityMap, setLocalAbilityMap] = useState<Record<string, any> | null>(null)
  const [stunProbeResults, setStunProbeResults] = useState<Array<Record<string, any>>>([])
  const preferredStunUrlsRef = useRef<string[]>([])

  const [wakingDeviceIds, setWakingDeviceIds] = useState<string[]>([])
  const [localAllowAssist, setLocalAllowAssist] = useState<boolean>(true)
  const [localAssistCode, setLocalAssistCode] = useState<string>(() => generateAssistCode())

  const [fileTransferDeviceId, setFileTransferDeviceId] = useState<string | null>(null)
  const [fileTransferStart, setFileTransferStart] = useState<{ remoteDir: string; label: string } | null>(null)
  const openFileTransfer = useCallback((deviceId: string, opts?: { remoteDir?: string; label?: string }) => {
    setFileTransferStart(opts?.remoteDir ? { remoteDir: opts.remoteDir, label: opts.label || '' } : null)
    setFileTransferDeviceId(deviceId)
  }, [])
  const [localFiles, setLocalFiles] = useState<FileNode[]>(INITIAL_LOCAL_FILES)
  const [remoteFiles, setRemoteFiles] = useState<FileNode[]>(INITIAL_REMOTE_FILES)
  const [transferTasks, setTransferTasks] = useState<TransferTask[]>([])

  const [terminalDeviceId, setTerminalDeviceId] = useState<string | null>(null)
  const [chromeDeviceId, setChromeDeviceId] = useState<string | null>(null)
  const [pluginTargetDeviceId, setPluginTargetDeviceId] = useState<string | null>(null)
  const [preferredPluginId, setPreferredPluginId] = useState<string | null>(null)
  const [activePluginSession, setActivePluginSession] = useState<PluginSessionView | null>(null)
  const activePluginSessionRef = useRef<PluginSessionView | null>(null)
  activePluginSessionRef.current = activePluginSession
  const [cdpTunnels, setCdpTunnels] = useState<
    Record<string, { ruleId: string; localPort: number; remotePort: number; targetClientId: string }>
  >({})
  const [portMappingDeviceId, setPortMappingDeviceId] = useState<string | null>(null)
  const [nasDeviceId, setNasDeviceId] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false)
  const [settingsCategory, setSettingsCategory] = useState<SettingCategory>('general')
  const [signalingConnected, setSignalingConnected] = useState<boolean>(false)
  const [signalingAuthRejected, setSignalingAuthRejected] = useState<SignalingAuthRejection | null>(null)
  const [signalingRttMs, setSignalingRttMs] = useState<number>(0)
  const [rttHistory, setRttHistory] = useState<number[]>([])
  const [lanIps, setLanIps] = useState<string[]>([])
  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'disconnected' | 'failed'>('connecting')
  const [reconnectOverlay, setReconnectOverlay] = useState<{
    active: boolean
    attempt: number
    maxAttempts: number
    message: string
  } | null>(null)
  const [remoteCursor, setRemoteCursor] = useState<RemoteCursorShape | null>(null)
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const signalingRef = useRef<SignalingClient | null>(null)
  const rtcRef = useRef<WebRTCSessionManager | null>(null)
  const hostRtcRef = useRef<WebRTCSessionManager | null>(null)
  const sessionPoolRef = useRef<ControllerSessionPool<RemoteSessionConfig, ControllerSlotRuntime>>(
    new ControllerSessionPool<RemoteSessionConfig, ControllerSlotRuntime>({ maxSessions: 6 })
  )
  const handleIncomingControlRef = useRef<(msg: any, peerClientId?: string) => void>(() => {})
  const pendingControllerSessionRef = useRef<{
    sessionId: string
    remoteClientId: string
  } | null>(null)
  const lastUntrustedNotifyRef = useRef<number>(0)
  const activeHostPeerIdRef = useRef<string | null>(null)
  const releaseSessionVirtualDisplaysRef = useRef<() => void>(() => {})
  const activeHostSessionIdRef = useRef<string | null>(null)
  const hostSessionGenRef = useRef<number>(0)
  const hostSessionPolicyRef = useRef<{
    autoLockOnDisconnect: boolean
    privacyActive: boolean
    mutedByRemote: boolean
    virtualDisplayIds: number[]
    originalDisplayMode?: {
      displayIndex: number
      width: number
      height: number
      refreshRate?: number
      hiDPI?: boolean
    } | null
  }>({
    autoLockOnDisconnect: false,
    privacyActive: false,
    mutedByRemote: false,
    virtualDisplayIds: [],
    originalDisplayMode: null,
  })
  const sessionFsmRef = useRef(createRemoteSessionStateMachine())
  const authFsmHandlersRef = useRef<{
    markAuthExpired: (reason?: string) => void
    markAuthKicked: (reason?: string) => void
  }>({
    markAuthExpired: () => {},
    markAuthKicked: () => {},
  })
  const activeHostDisplayIndexRef = useRef<number>(0)
  const activeHostNativeStreamIdRef = useRef<string | null>(null)
  const activeHostAudioStreamIdRef = useRef<string | null>(null)
  const activeHostShowsCursorRef = useRef<boolean>(false)
  const cursorPollTimerRef = useRef<number | null>(null)
  const transferControlMapRef = useRef<Map<string, TransferTask['status']>>(new Map())
  const clipboardPullSeenRef = useRef<Set<string>>(new Set())
  const standaloneStartedRef = useRef<boolean>(false)
  const lastCursorHashRef = useRef<string>('')
  const activeSessionRef = useRef<RemoteSessionConfig | null>(null)
  const settingsRef = useRef<AppSettings>(settings)
  const activeControlledSessionRef = useRef<ControlledSessionBannerState | null>(null)
  const controlledSessionsRef = useRef<ControlledSessionBannerState[]>([])
  const activeVirtualDisplayIdRef = useRef<number | null>(null)
  const hostMicPlayerRef = useRef<NativeAudioPlayer | null>(null)
  const localAbilityMapRef = useRef<Record<string, any> | null>(null)
  const secondScreenRef = useRef<SecondScreenState>(secondScreen)
  const secondScreenFallbackRef = useRef<{
    stream: MediaStream | null
    timer: number | null
    watchdogTimer: number | null
    video: HTMLVideoElement | null
    pumpNow?: () => void
  } | null>(null)
  const secondScreenWatchdogRef = useRef<number | null>(null)
  const secondScreenFramesRef = useRef<number>(0)
  const secondScreenReconfigBusyRef = useRef<boolean>(false)
  const secondScreenPendingScreenRef = useRef<Record<string, any> | null>(null)
  const secondScreenRtcPeersRef = useRef<
    Map<string, { pc: RTCPeerConnection; dc: RTCDataChannel | null; sender: RTCRtpSender | null }>
  >(new Map())
  const secondScreenRtcStreamRef = useRef<{ displayId: number; stream: MediaStream } | null>(null)
  const secondScreenRtcSignalRef = useRef<
    ((token: string, receiverId: string, signal: any) => Promise<void>) | null
  >(null)
  const stopSecondScreenRtcPeersRef = useRef<((targetReceiverId?: string) => void) | null>(null)
  const reconfigureSecondScreenRef = useRef<
    ((w: number, h: number, orientation: 'landscape' | 'portrait', scaleMode?: SecondScreenScaleMode, receiverScr?: Record<string, any>) => Promise<void>) | null
  >(null)
  const startSecondScreenFallbackRef = useRef<
    ((token: string, virtualDisplayId: number, width: number, height: number, fps: number) => Promise<void>) | null
  >(null)
  /** Creates the virtual display once a receiver joins (the session alone never touches the host's displays). */
  const attachSecondScreenDisplayRef = useRef<
    ((scr?: Record<string, any> | null, scaleOverride?: SecondScreenScaleMode) => Promise<void>) | null
  >(null)
  /** Removes the virtual display when the last receiver leaves. */
  const detachSecondScreenDisplayRef = useRef<((reason?: string) => Promise<void>) | null>(null)
  /**
   * The receiver the display is shaped for (the first to join); other receivers show it letterboxed. Its last
   * reported scale step is kept so only a step it changes (its scale button) overrides the host's setting.
   */
  const ssPrimaryReceiverRef = useRef<string | null>(null)
  const ssPrimaryScaleRef = useRef<SecondScreenScaleMode | null>(null)
  /** Host-side throttle for receiver resizes: trailing debounce plus a minimum gap between display mode switches. */
  const ssFitTimerRef = useRef<number | null>(null)
  const ssLastFitAtRef = useRef(0)
  const ssLatestScreenRef = useRef<Record<string, any> | null>(null)
  const termOwnerMapRef = useRef<Map<string, string>>(new Map())
  const chromeOwnerClientIdRef = useRef<string | null>(null)
  const portOwnerMapRef = useRef<Map<string, string>>(new Map())
  const pluginSessionOwnerMapRef = useRef<Map<string, string>>(new Map())
  const localTunnelRulesRef = useRef<
    Map<string, { targetClientId: string; remoteHost: string; remotePort: number; localPort: number }>
  >(new Map())
  const localTunnelConnsRef = useRef<
    Map<string, { ruleId: string; targetClientId: string; ready: boolean; queue: string[] }>
  >(new Map())
  const ruleBytesRef = useRef<Map<string, number>>(new Map())
  const ruleBytesFlushTimerRef = useRef<number | null>(null)
  const devicesRef = useRef<Device[]>([])
  const livePeersRef = useRef<RemotePeerSummary[]>([])
  livePeersRef.current = livePeers
  const trustedPeersRef = useRef<TrustedPeerRecord[]>([])
  trustedPeersRef.current = trustedPeers
  // Trusted-peer keys sent to the authority hub: on a scoped hub two devices that trust each other see each other.
  const trustedWatchKeys = useMemo(
    () =>
      Array.from(
        new Set(
          trustedPeers
            // P7 receivers (P-256) are not peers on a hub: they never register, so there is nothing to watch.
            .filter((t) => t.alg !== 'p256')
            .map((t) => String(t.publicKeyHex || '').toLowerCase())
            .filter(Boolean)
        )
      )
        .sort()
        .slice(0, 64)
        .join(','),
    [trustedPeers]
  )
  const lanHostPortRef = useRef(0)
  lanHostPortRef.current = lanHostStatus?.running ? Number(lanHostStatus.port || 0) : 0

  // ---- Controlled-endpoint session authorization (the hub only routes; this endpoint decides) ----
  // The single host-session grant: set ONLY when the user accepted, this device verified the peer's Ed25519 trust,
  // or an authority hub vouched for same-account / assist-code autoAccept. webrtc:offer, session:resume,
  // channel:event and channel:rpc from anyone else are refused.
  const legacySameAccountNoticeRef = useRef<Set<string>>(new Set())
  const deviceEnrollmentStatusRef = useRef<string>('idle')
  const deviceAccountMessageRef = useRef<(msg: Record<string, any>) => boolean>(() => false)
  const hostGrantRef = useRef<{
    sessionId: string
    peerId: string
    client: SignalingClient | null
    verifiedPub: string
    expiresAt: number
    /** D2a: what this host lets the controller do. view drops input and side-effecting RPC (renderer and main). */
    permission: 'full' | 'view'
  } | null>(null)

  const isOwnLanHubClient = (client: SignalingClient | null | undefined) => client instanceof IpcHubClient

  const lanHostStatusRef = useRef(lanHostStatus)
  lanHostStatusRef.current = lanHostStatus
  /** This device's own LAN hub, when it is up and hosts the wireless second screen (not an external 9446 server). */
  const getLanSecondScreenTransport = useCallback((): { port: number; client: SignalingClient } | null => {
    const st = lanHostStatusRef.current
    if (!st?.running || st.externalServerDetected || st.secondScreenHub === false || !st.port) return null
    const c = lanSelfClientRef.current
    if (!c || !c.connected) return null
    return { port: st.port, client: c }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const isAuthorityHubClient = (client: SignalingClient | null | undefined) =>
    Boolean(client && !isOwnLanHubClient(client) && isAuthoritySignalingUrl(client.getUrl(), settingsRef.current))

  /** Hubs whose stamped `fromVerifiedPublicKeyHex` we believe: our own LocalLanHost and the authority hub. */
  const isTrustedStampHubClient = (client: SignalingClient | null | undefined) =>
    isOwnLanHubClient(client) || isAuthorityHubClient(client)

  const grantHostSession = (
    sessionId: string,
    peerId: string,
    client: SignalingClient | null,
    verifiedPub?: string,
    permission: 'full' | 'view' = 'full'
  ) => {
    hostGrantRef.current = {
      sessionId,
      peerId,
      client,
      verifiedPub: isTrustedStampHubClient(client) ? String(verifiedPub || '').toLowerCase() : '',
      expiresAt: 0,
      permission,
    }
    void window.easyRemoteNative?.setHostInputPermission?.(permission).catch(() => {})
  }

  /**
   * Y1 L1 (networking.md D7): the host's signed half of the end-to-end handshake, sent in session:accept. ok:false
   * means refuse: a forged or replayed request, a downgrade from a controller that proved binding before, or binding
   * required by settings. An older controller (no e2e block) gets ok with level unverified.
   */
  const hostE2eAccept = async (
    sessionId: string,
    controllerClientId: string,
    peerAuth: unknown
  ): Promise<{ ok: boolean; reason?: string; level?: E2eLevel; verificationCode?: string; hostAuth?: E2eHostAuth }> => {
    const native = window.easyRemoteNative
    if (!native?.e2eHostAccept) return { ok: true, level: 'unverified' }
    const res: { ok: boolean; reason?: string; level?: E2eLevel; verificationCode?: string; hostAuth?: E2eHostAuth } =
      await native
        .e2eHostAccept({
          sessionId,
          controllerClientId,
          hostClientId: clientId,
          peerAuth: (peerAuth as PeerAuthProof) || null,
          requireBinding: Boolean(settingsRef.current.requireE2eBinding),
        })
        .catch(() => ({ ok: false, reason: 'e2e-error' }))
    // L3b: seal before the accept goes out, so nothing from this session ever crosses the hub in the clear.
    if (res.ok && res.level && res.level !== 'unverified') {
      if (!(await registerSignalSeal(controllerClientId, sessionId, 'host'))) return { ok: false, reason: 'e2e-error' }
    }
    return res
  }

  /** Y1 L3b: hand the session's seal keys to the signaling seal registry for this peer. */
  const registerSignalSeal = async (peerClientId: string, sessionId: string, role: E2eRole): Promise<boolean> => {
    const native = window.easyRemoteNative
    if (!native?.e2eKeys || !peerClientId) return false
    const k = await native.e2eKeys({ sessionId, role, purpose: 'seal' }).catch(() => null)
    if (!k?.ok || !(k.c2h instanceof Uint8Array) || !(k.h2c instanceof Uint8Array)) return false
    return signalSeal
      .register(peerClientId, sessionId, role, { c2h: k.c2h, h2c: k.h2c })
      .then(() => true)
      .catch(() => false)
  }

  /**
   * Y1: a data-channel RPC counts as the secure channel only when this hosted session is bound end to end; an older
   * controller's channel could have been set up through a hub that rewrote the DTLS fingerprints.
   */
  const hostChannelVia = (): HostRpcVia =>
    (activeControlledSessionRef.current?.identityLevel || 'unverified') === 'unverified' ? 'signal' : 'dc'

  const refuseForE2e = (
    client: SignalingClient | null | undefined,
    toClientId: string,
    sessionId: string,
    fromName: string | undefined,
    reason: string | undefined
  ) => {
    client?.send({ type: 'session:reject', toClientId, sessionId, message: e2eFailureMessage(reason) })
    pushToast('warning', `已拒绝「${fromName || '对方设备'}」的连接：${e2eFailureMessage(reason)}`)
  }

  /** Permission of the granted controller; anyone else gets none of the host's control or RPC surface from here. */
  const hostPermissionFor = (peerId: string | undefined) => {
    const g = hostGrantRef.current
    return g && peerId && g.peerId === peerId ? g.permission : 'full'
  }

  /** Effective grant: the lower of what the trust record allows and what the controller asked for. */
  const effectiveHostPermission = (mode: unknown, trustPermission?: unknown): 'full' | 'view' =>
    minPermission(normalizePermission(trustPermission, 'full'), permissionForMode(mode)) === 'full' ? 'full' : 'view'

  const getValidHostGrant = () => {
    const g = hostGrantRef.current
    if (!g) return null
    if (g.expiresAt && Date.now() > g.expiresAt) {
      hostGrantRef.current = null
      return null
    }
    return g
  }

  const isGrantedHostPeer = (
    peerId: string | undefined,
    client: SignalingClient | null | undefined,
    sessionId?: string
  ) => {
    const g = getValidHostGrant()
    if (!g || !peerId || g.peerId !== peerId) return false
    if (sessionId && g.sessionId !== sessionId) return false
    if (g.client && client && g.client !== client) return false
    return true
  }

  const isControllerRemotePeer = (peerId: string | undefined) =>
    Boolean(peerId && sessionPoolRef.current.list().some((slot) => slot.session.remoteClientId === peerId))

  /** channel:event / relay:channel are bidirectional: accept from our granted controller or a host we control. */
  const isSessionCounterpart = (peerId: string | undefined, client: SignalingClient | null | undefined) =>
    isGrantedHostPeer(peerId, client) || isControllerRemotePeer(peerId)

  /**
   * Out-of-band RPC over signaling. Allowed for: the granted controller; a sender whose hub-verified device key is
   * the granted controller's key (its pop-out windows) or a locally trusted (paired) key; a same-account peer as
   * reported by the authority hub; or a small read-only set before acceptance.
   */
  const isHostRpcAuthorized = (msg: Record<string, any>, client: SignalingClient | null | undefined) => {
    const from = String(msg.fromClientId || '')
    if (!from) return false
    if (isGrantedHostPeer(from, client)) return true
    const vpub = isTrustedStampHubClient(client) ? String(msg.fromVerifiedPublicKeyHex || '').toLowerCase() : ''
    if (vpub) {
      const g = getValidHostGrant()
      if (g?.verifiedPub && g.verifiedPub === vpub) return true
      if (trustedPeersRef.current.some((t) => String(t.publicKeyHex || '').toLowerCase() === vpub)) return true
    }
    const cur = settingsRef.current
    const localAccountId = cur.account?.loggedIn ? cur.account.accountId : ''
    if (localAccountId && cur.allowSameAccountControl !== false && isAuthorityHubClient(client)) {
      const peers = livePeersRef.current
      if (peers.some((p) => p.clientId === from && p.accountId === localAccountId)) return true
      if (vpub && peers.some((p) => p.accountId === localAccountId && String(p.verifiedPublicKeyHex || '').toLowerCase() === vpub)) {
        return true
      }
    }
    const localWsId = workspaceCaRef.current?.configured ? workspaceCaRef.current.workspaceId : ''
    if (localWsId && vpub && livePeersRef.current.some((p) => p.workspaceId === localWsId && String(p.publicKeyHex || '').toLowerCase() === vpub)) {
      return true
    }
    return PRE_SESSION_READONLY_RPC.has(String(msg.action || ''))
  }
  const appLowPowerRef = useRef(false)
  const signalingConnectedRef = useRef(false)
  const lastRttUiUpdateAtRef = useRef(0)
  const lastDisplayedRttRef = useRef(0)
  const signalingRttMsRef = useRef(0)
  const [deviceSnapshots, setDeviceSnapshots] = useState<Record<string, string>>({})
  const portMappingsRef = useRef<PortMappingRule[]>([])
  const addPortMappingRef = useRef<
    ((rule: Omit<PortMappingRule, 'id' | 'bytesTransferred'>) => Promise<{ ok: boolean; ruleId?: string; localPort?: number; error?: string; code?: string }>) | null
  >(null)

  useEffect(() => {
    portMappingsRef.current = portMappings
  }, [portMappings])

  const recordRuleBytes = useCallback((ruleId: string, deltaBytes: number) => {
    if (!ruleId || deltaBytes <= 0) return
    const nextTotal = (ruleBytesRef.current.get(ruleId) || 0) + deltaBytes
    ruleBytesRef.current.set(ruleId, nextTotal)
    if (ruleBytesFlushTimerRef.current !== null) return
    ruleBytesFlushTimerRef.current = window.setTimeout(() => {
      ruleBytesFlushTimerRef.current = null
      const snapshot = new Map(ruleBytesRef.current)
      const fmt = (bytes: number) => {
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
        if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
      }
      setPortMappings((prev) =>
        prev.map((r) => {
          const total = snapshot.get(r.id)
          if (total === undefined) return r
          const formatted = fmt(total)
          return r.bytesTransferred === formatted ? r : { ...r, bytesTransferred: formatted }
        })
      )
    }, 500)
  }, [])

  const updateRuleTunnelState = useCallback(
    (
      ruleId: string,
      patch: Partial<Pick<PortMappingRule, 'transportMode' | 'lastErrorCode' | 'lastError'>>
    ) => {
      if (!ruleId) return
      setPortMappings((prev) =>
        prev.map((r) => (r.id === ruleId ? { ...r, ...patch } : r))
      )
    },
    []
  )

  // Tunnel targets are in-process "auth URLs": they carry this device's own credentials, and only when the tunnel
  // lives on the authority hub. The socket opener (renderer or main) moves them into headers / subprotocols.
  const attachOwnTunnelCredentials = useCallback((url: string) => {
    const clean = stripWsAuthUrl(url)
    const s = settingsRef.current
    if (!clean || !isAuthorityHubOrigin(clean, s)) return clean
    try {
      const u = new URL(clean)
      const hubToken = String(s.signalingToken || '').trim()
      const accountToken = s.account?.loggedIn ? String(s.account.token || '').trim() : ''
      if (hubToken) u.searchParams.set('token', hubToken)
      if (accountToken) u.searchParams.set('accountToken', accountToken)
      return u.toString()
    } catch {
      return clean
    }
  }, [])

  /** Bare tunnel URL (no credentials): safe to hand to a peer device. */
  const buildBareTunnelWsUrl = useCallback((baseSignalUrl: string, tunnelId: string, role: 'controller' | 'host') => {
    const u = new URL(baseSignalUrl || DEFAULT_LOCAL_SIGNALING_URL)
    if (u.protocol === 'http:') u.protocol = 'ws:'
    else if (u.protocol === 'https:') u.protocol = 'wss:'
    u.pathname = API_PATHS.TUNNEL_WS
    u.search = ''
    u.searchParams.set('tunnelId', tunnelId)
    u.searchParams.set('role', role)
    return u.toString()
  }, [])

  /** Tunnel URL for a socket this device opens itself: bare URL plus own credentials if the hub is the authority. */
  const buildTunnelWsUrl = useCallback(
    (baseSignalUrl: string, tunnelId: string, role: 'controller' | 'host') =>
      attachOwnTunnelCredentials(buildBareTunnelWsUrl(baseSignalUrl, tunnelId, role)),
    [attachOwnTunnelCredentials, buildBareTunnelWsUrl]
  )

  const isSelfLoopPortTarget = useCallback(
    (remoteHost: string, remotePort: number, signalUrl?: string) => {
      const p = Number(remotePort)
      if (!Number.isFinite(p) || p <= 0) return false
      const h = String(remoteHost || '127.0.0.1').trim().toLowerCase()
      const isLoopHost = h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0'
      let sigHost = ''
      let sigPort = 9446
      if (signalUrl) {
        try {
          const su = new URL(signalUrl)
          sigHost = String(su.hostname || '').trim().toLowerCase()
          sigPort = su.port ? Number(su.port) : su.protocol === 'https:' || su.protocol === 'wss:' ? 443 : 80
        } catch {
          // ignore
        }
      }
      if (!isLoopHost && (!sigHost || h !== sigHost)) return false
      return p === 9446 || p === 9447 || p === sigPort
    },
    []
  )

  useEffect(() => {
    settingsRef.current = settings
  }, [settings])

  useEffect(() => {
    controlledSessionsRef.current = controlledSessions
    activeControlledSessionRef.current = controlledSessions[0] ?? null
  }, [controlledSessions])

  const upsertControlledSession = useCallback((entry: ControlledSessionBannerState) => {
    setControlledSessions([entry])
  }, [])

  const removeControlledSession = useCallback((sessionId?: string) => {
    setControlledSessions((prev) =>
      sessionId ? prev.filter((s) => s.sessionId !== sessionId) : []
    )
  }, [])

  // Controller-created virtual displays (never second-screen displays, which the host creates for itself).
  const releaseVirtualDisplays = (ids: number[]) => {
    for (const vdId of ids) {
      if (vdId) window.easyRemoteNative?.removeVirtualDisplay?.(vdId).catch(() => {})
    }
  }
  const releaseSessionVirtualDisplays = () => {
    const ids = hostSessionPolicyRef.current.virtualDisplayIds
    hostSessionPolicyRef.current.virtualDisplayIds = []
    releaseVirtualDisplays(ids)
  }
  releaseSessionVirtualDisplaysRef.current = releaseSessionVirtualDisplays

  const teardownHostSession = useCallback(
    (
      reason:
        | 'remote_close'
        | 'peer_disconnect'
        | 'host_ice_disconnected'
        | 'local_disconnect'
        | 'takeover_handoff',
      opts?: { lockHost?: boolean; expectedSessionId?: string }
    ) => {
      const currentSid = activeHostSessionIdRef.current
      if (opts?.expectedSessionId && currentSid && opts.expectedSessionId !== currentSid) {
        return false
      }
      // NAS P2: shares a controller mounted here go away with its session (after the ICE-restart grace window).
      const endingPeer = activeHostPeerIdRef.current
      if (endingPeer && reason !== 'takeover_handoff') {
        const unmount = () => {
          if (activeHostPeerIdRef.current === endingPeer) return
          void window.easyRemoteNative?.nasUnmountPeer?.(endingPeer).catch(() => {})
        }
        if (reason === 'host_ice_disconnected') window.setTimeout(unmount, 65_000)
        else window.setTimeout(unmount, 0)
      }
      if (reason === 'host_ice_disconnected') {
        // Keep the grant briefly so the same controller can ICE-restart / re-offer the same session.
        if (hostGrantRef.current && !hostGrantRef.current.expiresAt) {
          hostGrantRef.current.expiresAt = Date.now() + 60_000
        }
      } else if (reason !== 'takeover_handoff') {
        hostGrantRef.current = null
        void window.easyRemoteNative?.setHostInputPermission?.('full').catch(() => {})
      }
      // Y1: the session key goes with the session; an ICE-restart grace window keeps it for the same controller.
      if (currentSid && reason !== 'host_ice_disconnected') {
        signalSeal.unregisterSession(currentSid)
        void window.easyRemoteNative?.e2eEnd?.({ sessionId: currentSid, role: 'host' }).catch(() => {})
      }
      hostSessionGenRef.current += 1
      if (cursorPollTimerRef.current !== null) {
        window.clearInterval(cursorPollTimerRef.current)
        cursorPollTimerRef.current = null
      }
      lastCursorHashRef.current = ''
      activeHostShowsCursorRef.current = false
      if (activeHostNativeStreamIdRef.current) {
        window.easyRemoteNative
          ?.stopNativeMediaStream?.(activeHostNativeStreamIdRef.current)
          .catch(() => {})
        activeHostNativeStreamIdRef.current = null
      }
      if (activeHostAudioStreamIdRef.current) {
        window.easyRemoteNative
          ?.stopNativeMediaStream?.(activeHostAudioStreamIdRef.current)
          .catch(() => {})
        activeHostAudioStreamIdRef.current = null
      }
      if (hostMicPlayerRef.current) {
        hostMicPlayerRef.current.dispose()
        hostMicPlayerRef.current = null
      }
      hostRtcRef.current?.setHostVideoPaused(false)
      hostRtcRef.current?.cleanup()
      if (activeHostRtcRef.current && activeHostRtcRef.current !== hostRtcRef.current) {
        activeHostRtcRef.current.setHostVideoPaused(false)
        activeHostRtcRef.current.cleanup()
      }
      window.easyRemoteNative?.injectInput?.({ type: 'release_all_mouse' }).catch(() => {})
      activeHostSessionIdRef.current = null
      activeHostPeerIdRef.current = null

      if (reason === 'takeover_handoff') {
        // The new session's controller (often the same phone reconnecting) makes its own display: the old
        // session's displays go now instead of piling up beside the desktop. Privacy and mute carry over.
        releaseSessionVirtualDisplays()
        removeControlledSession()
        return true
      }

      removeControlledSession(opts?.expectedSessionId)
      const policy = hostSessionPolicyRef.current
      hostSessionPolicyRef.current = {
        autoLockOnDisconnect: false,
        privacyActive: false,
        mutedByRemote: false,
        virtualDisplayIds: [],
        originalDisplayMode: null,
      }

      window.easyRemoteNative?.setPrivacyScreen?.({ mode: 'off' }).catch(() => {})
      if (policy.mutedByRemote || reason !== 'local_disconnect') {
        window.easyRemoteNative?.setSystemMute?.(false).catch(() => {})
      }
      if (policy.originalDisplayMode) {
        window.easyRemoteNative
          ?.injectInput?.({
            type: 'set_display_mode',
            ...policy.originalDisplayMode,
          })
          .catch(() => {})
      }
      releaseVirtualDisplays(policy.virtualDisplayIds)
      if (Boolean(opts?.lockHost) || policy.autoLockOnDisconnect) {
        window.easyRemoteNative?.lockScreen?.().catch(() => {})
      }
      return true
    },
    [removeControlledSession]
  )
  teardownHostSessionRef.current = teardownHostSession
  e2eHostMismatchRef.current = (sessionId: string, reason: string) => {
    if (activeHostSessionIdRef.current !== sessionId) return
    const peer = activeHostPeerIdRef.current
    if (peer) {
      ;(activeHostSignalClientRef.current || signalingRef.current)?.send({
        type: 'session:reject',
        toClientId: peer,
        sessionId,
        message: e2eFailureMessage(reason),
      })
    }
    teardownHostSession('local_disconnect', { expectedSessionId: sessionId })
    pushToast('error', e2eFailureMessage(reason))
  }

  const updatePasteFileTransfer = useCallback((next: PasteFileTransferState | null) => {
    if (pasteDismissTimerRef.current !== null) {
      window.clearTimeout(pasteDismissTimerRef.current)
      pasteDismissTimerRef.current = null
    }
    setPasteFileTransfer(next)
    if (next && next.status === 'done') {
      pasteDismissTimerRef.current = window.setTimeout(() => {
        pasteDismissTimerRef.current = null
        setPasteFileTransfer(null)
      }, 3500)
    }
  }, [])

  const dismissPasteFileTransfer = useCallback(() => {
    if (pasteDismissTimerRef.current !== null) {
      window.clearTimeout(pasteDismissTimerRef.current)
      pasteDismissTimerRef.current = null
    }
    setPasteFileTransfer(null)
  }, [])

  const markFirstFrameRendered = useCallback(() => {
    const activeSlot = sessionPoolRef.current.getActive()
    if (activeSlot) {
      activeSlot.runtime.hasFirstFrame = true
      if (activeSlot.runtime.enterWatchdogTimer !== null) {
        window.clearTimeout(activeSlot.runtime.enterWatchdogTimer)
        activeSlot.runtime.enterWatchdogTimer = null
      }
      for (const t of activeSlot.runtime.keyframeKickTimers) {
        window.clearTimeout(t)
      }
      activeSlot.runtime.keyframeKickTimers = []
    }
    setConnectStage('connected')
  }, [])

  useEffect(() => {
    secondScreenRef.current = secondScreen
  }, [secondScreen])

  const transitionSessionFsm = useCallback(
    (next: RemoteSessionState, meta?: Record<string, unknown>) => {
      const fsm = sessionFsmRef.current
      if (fsm.getState() === next) return true
      return fsm.transition(next, meta).ok
    },
    []
  )

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const pushToast = useCallback(
    (type: ToastItem['type'], message: string) => {
      const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      setToasts((prev) => [...prev.slice(-3), { id, type, message }])
      setTimeout(() => {
        dismissToast(id)
      }, 3400)
    },
    [dismissToast]
  )

  const closeSessionFsm = useCallback((reason: string) => {
    const fsm = sessionFsmRef.current
    if (fsm.getState() === REMOTE_SESSION_STATES.IDLE) return
    fsm.transition(REMOTE_SESSION_STATES.CLOSING, { reason })
    fsm.transition(REMOTE_SESSION_STATES.CLOSED, { reason })
    fsm.transition(REMOTE_SESSION_STATES.IDLE, { reason })
    if (fsm.getState() !== REMOTE_SESSION_STATES.IDLE) {
      fsm.reset(REMOTE_SESSION_STATES.IDLE)
    }
  }, [])

  const authorityIceEndpointRef = useRef<{ httpBase: string; relayTok: string; accTok: string } | null>(null)
  const nativeMediaTransportRef = useRef<NativeMediaTransportClient | null>(null)
  const mediaPacketListenersRef = useRef<Set<(pkt: MediaPacketPayload) => void>>(new Set())

  const syncActiveSlotToUi = useCallback(() => {
    const pool = sessionPoolRef.current
    const activeSlot = pool.getActive()
    setOpenSessions(pool.list().map((item) => item.session))
    const activeSess = activeSlot?.session || null
    activeSessionRef.current = activeSess
    setActiveSession(activeSess)
    rtcRef.current = activeSlot?.runtime.rtc || null
    nativeMediaTransportRef.current = activeSlot?.runtime.nativeMediaTransport || null
    activeVirtualDisplayIdRef.current = activeSlot?.runtime.virtualDisplayId ?? null
    pendingControllerSessionRef.current = activeSlot?.runtime.pendingSession ?? null
    setLiveMediaStream(activeSlot?.runtime.liveMediaStream ?? null)
    setRelayFrame(activeSlot?.runtime.relayFrame ?? null)
    setLiveStats(activeSlot?.runtime.liveStats ?? null)
    setConnectionState(activeSlot?.runtime.connectionState ?? 'connecting')
    setConnectStage(activeSlot?.runtime.connectStage ?? 'signaling')
    setConnectStartedAt(activeSlot?.runtime.connectStartedAt ?? null)
    setReconnectOverlay(activeSlot?.runtime.reconnectOverlay ?? null)
    setRemoteCursor(activeSlot?.runtime.remoteCursor ?? null)
    setRemoteControlUntrusted(activeSlot?.runtime.remoteControlUntrusted ?? false)
    setRemoteCaptureUntrusted(activeSlot?.runtime.remoteCaptureUntrusted ?? false)
    setRemoteDisplayModes(activeSlot?.runtime.remoteDisplayModes ?? [])
  }, [])

  const updateControllerSlotSession = useCallback(
    (
      sessionId: string | null | undefined,
      updater: ((prev: RemoteSessionConfig) => RemoteSessionConfig) | Partial<RemoteSessionConfig>
    ) => {
      if (!sessionId) return null
      const pool = sessionPoolRef.current
      const updated = pool.updateSession(sessionId, updater)
      if (!updated) return null
      setOpenSessions(pool.list().map((item) => item.session))
      if (pool.activeSessionId === sessionId) {
        activeSessionRef.current = updated.session
        setActiveSession(updated.session)
      }
      return updated.session
    },
    []
  )

  const closeDirectMediaTransport = useCallback((sessionId?: string) => {
    const pool = sessionPoolRef.current
    const targetSlot = sessionId ? pool.get(sessionId) : pool.getActive()
    if (targetSlot?.runtime.nativeMediaTransport) {
      targetSlot.runtime.nativeMediaTransport.close()
      targetSlot.runtime.nativeMediaTransport = null
    }
    if (targetSlot) {
      targetSlot.runtime.receivedNativeRoute = null
    }
    if (!sessionId || pool.activeSessionId === sessionId) {
      if (nativeMediaTransportRef.current && nativeMediaTransportRef.current !== targetSlot?.runtime.nativeMediaTransport) {
        nativeMediaTransportRef.current.close()
      }
      nativeMediaTransportRef.current = null
    }
  }, [])

  const deliverNativePacket = useCallback(
    (pkt: MediaPacketPayload, route: NonNullable<MediaPacketPayload['route']>, targetSessionId?: string) => {
      const pool = sessionPoolRef.current
      const slot = (targetSessionId ? pool.get(targetSessionId) : null) || pool.getActive()
      const sid = slot?.sessionId || activeSessionRef.current?.sessionId
      if (!sid) return
      const isActive = !slot || pool.activeSessionId === sid
      pkt.route = route

      if (pkt.packetType !== 4) {
        const slotRtc = slot?.runtime.rtc || rtcRef.current
        const lastRoute = slot?.runtime.receivedNativeRoute ?? null
        if (
          lastRoute === 'rtc' &&
          route === 'signaling' &&
          (slotRtc?.isMediaVideoConnected() || slotRtc?.isChannelOpen(STREAMER_CHANNELS.BINARY))
        ) {
          // Drop late signaling relay delta frames after P2P DataChannel upgrade
          return
        }
        if (lastRoute !== route) {
          // Each transport route must begin on an independently decodable IDR keyframe.
          if (pkt.packetType === 2) {
            slotRtc?.requestMediaKeyframe()
            return
          }
          if (slot) {
            slot.runtime.receivedNativeRoute = route
            slot.runtime.connectionState = 'connected'
            slot.runtime.reconnectOverlay = null
            slot.runtime.connectStage = 'connected'
          }
          if (isActive) {
            setConnectionState('connected')
            setReconnectOverlay(null)
            setConnectStage('connected')
            const fsmState =
              route === 'rtc'
                ? slotRtc?.getTransportPath() === 'relay-turn'
                  ? REMOTE_SESSION_STATES.STREAMING_TURN
                  : REMOTE_SESSION_STATES.STREAMING_P2P
                : REMOTE_SESSION_STATES.STREAMING_WS
            transitionSessionFsm(fsmState, { source: route, sessionId: sid })
          }
        }
      }

      if (isActive) {
        for (const fn of mediaPacketListenersRef.current) fn(pkt)
      }
    },
    [transitionSessionFsm]
  )

  const createControllerSlotRuntime = useCallback(
    (
      sessionId: string,
      config: RemoteSessionConfig,
      signalClientOverride?: SignalingClient,
      directWsUrl?: string
    ): ControllerSlotRuntime => {
      const client = signalClientOverride || signalingRef.current
      if (!client) {
        throw new Error('SignalingClient is not initialized')
      }
      const slotRtc = new WebRTCSessionManager(client)
      slotRtc.setBindingHooks(makeSdpBindingHooks((sid, reason) => e2eControllerMismatchRef.current?.(sid, reason)))
      if (preferredStunUrlsRef.current.length > 0) {
        slotRtc.setPreferredStunServers(preferredStunUrlsRef.current)
      }
      const curSettings = settingsRef.current
      slotRtc.setCustomRelayServers(
        toRtcIceServers(curSettings.customRelayServers || []),
        curSettings.preferCustomRelayFirst !== false
      )
      applyRtcPathPolicy(slotRtc, curSettings)
      if (authorityIceEndpointRef.current) {
        const ep = authorityIceEndpointRef.current
        slotRtc.setAuthorityIceEndpoint(ep.httpBase, ep.relayTok, ep.accTok)
      }
      const q = config.quality || 'hd'
      const tierCap = q === 'original' ? 25 : q === 'speed' ? 6 : 16
      const locked = Boolean(config.customBitrateEnabled)
      slotRtc.setSoftBweConfig({
        enabled: !locked,
        maxMbps: locked ? config.customBitrateMbps || tierCap : tierCap,
      })

      const runtime: ControllerSlotRuntime = {
        rtc: slotRtc,
        signalClient: client,
        ...(directWsUrl ? { directWsUrl } : {}),
        nativeMediaTransport: null,
        liveMediaStream: null,
        relayFrame: null,
        liveStats: null,
        connectionState: 'connecting',
        connectStage: 'signaling',
        connectStartedAt: Date.now(),
        reconnectOverlay: null,
        remoteCursor: null,
        remoteControlUntrusted: false,
        remoteCaptureUntrusted: false,
        remoteDisplayModes: [],
        virtualDisplayId: null,
        receivedNativeRoute: null,
        pendingSession: null,
        disposed: false,
        hasFirstFrame: false,
        enterWatchdogTimer: null,
        keyframeKickTimers: [],
      }

      const isSlotActive = () => sessionPoolRef.current.activeSessionId === sessionId

      slotRtc.onRemoteStream = (stream) => {
        runtime.liveMediaStream = stream
        runtime.connectionState = 'connected'
        runtime.reconnectOverlay = null
        runtime.connectStage = 'first_frame'
        if (!isSlotActive()) return
        setLiveMediaStream(stream)
        setConnectionState('connected')
        setReconnectOverlay(null)
        setConnectStage('first_frame')
        transitionSessionFsm(
          activeSessionRef.current?.highSpeedTransit
            ? REMOTE_SESSION_STATES.STREAMING_TURN
            : REMOTE_SESSION_STATES.STREAMING_P2P,
          { source: 'webrtc_stream', sessionId }
        )
      }
      slotRtc.onRelayFrame = (frame) => {
        runtime.relayFrame = frame
        runtime.connectionState = 'connected'
        runtime.reconnectOverlay = null
        runtime.connectStage = 'connected'
        if (!isSlotActive()) return
        setRelayFrame(frame)
        setConnectionState('connected')
        setReconnectOverlay(null)
        setConnectStage('connected')
        transitionSessionFsm(REMOTE_SESSION_STATES.STREAMING_WS, { source: 'relay_frame', sessionId })
      }
      slotRtc.onStats = (stats) => {
        runtime.liveStats = stats
        if (isSlotActive()) setLiveStats(stats)
      }
      slotRtc.onConnectStage = (stage) => {
        runtime.connectStage = stage
        if (isSlotActive()) setConnectStage(stage)
      }
      slotRtc.onConnectionState = (st) => {
        if (st === 'connected') {
          runtime.connectionState = 'connected'
          runtime.reconnectOverlay = null
          if (isSlotActive()) {
            setConnectionState('connected')
            setReconnectOverlay(null)
          }
        } else if (st === 'failed') {
          runtime.connectionState = 'failed'
          runtime.reconnectOverlay = {
            active: true,
            attempt: 3,
            maxAttempts: 3,
            message: 'P2P 连接中断，可点击下方按钮立即切换中继加速或断开',
          }
          if (isSlotActive()) {
            setConnectionState('failed')
            setReconnectOverlay(runtime.reconnectOverlay)
            transitionSessionFsm(REMOTE_SESSION_STATES.RECONNECTING, { reason: 'ice_failed', sessionId })
          }
        } else if (st === 'disconnected') {
          runtime.connectionState = 'disconnected'
          runtime.reconnectOverlay = {
            active: true,
            attempt: 1,
            maxAttempts: 3,
            message: '网络波动，正在尝试无感重连...',
          }
          if (isSlotActive()) {
            setConnectionState('disconnected')
            setReconnectOverlay(runtime.reconnectOverlay)
            transitionSessionFsm(REMOTE_SESSION_STATES.RECONNECTING, { reason: 'ice_disconnected', sessionId })
          }
        } else if (st === 'connecting' || st === 'new') {
          runtime.connectionState = 'connecting'
          if (isSlotActive()) setConnectionState('connecting')
        }
      }
      slotRtc.onIceRestarting = (attempt, maxAttempts) => {
        runtime.connectionState = 'connecting'
        runtime.reconnectOverlay = {
          active: true,
          attempt,
          maxAttempts,
          message: `网络波动，正在无感重连（第 ${attempt}/${maxAttempts} 次）...`,
        }
        if (!isSlotActive()) return
        setConnectionState('connecting')
        setReconnectOverlay(runtime.reconnectOverlay)
        transitionSessionFsm(REMOTE_SESSION_STATES.RECONNECTING, {
          reason: 'ice_restart',
          attempt,
          maxAttempts,
          sessionId,
        })
      }
      slotRtc.onTransportChange = (path) => {
        updateControllerSlotSession(sessionId, {
          transportPath: path,
          highSpeedTransit: path === 'relay-tcp',
        })
        if (!isSlotActive()) return
        const mappedState =
          path === 'relay-tcp'
            ? REMOTE_SESSION_STATES.STREAMING_WS
            : path === 'relay-turn'
              ? REMOTE_SESSION_STATES.STREAMING_TURN
              : REMOTE_SESSION_STATES.STREAMING_P2P
        transitionSessionFsm(mappedState, { path, sessionId })
      }
      slotRtc.onControlMessage = (msg) => {
        const slot = sessionPoolRef.current.get(sessionId)
        handleIncomingControlRef.current(msg, slot?.session.remoteClientId || undefined)
      }
      slotRtc.onBinaryMediaPacket = (pkt) => {
        deliverNativePacket(pkt, 'rtc', sessionId)
      }

      return runtime
    },
    [deliverNativePacket, transitionSessionFsm, updateControllerSlotSession]
  )

  const teardownControllerSlot = useCallback(
    (
      sessionId: string,
      options?: {
        sendRemoteClose?: boolean
        reason?: string
        lockHost?: boolean
        kickedOut?: boolean
        toastMessage?: string
        toastType?: 'info' | 'warning' | 'error'
      }
    ) => {
      const pool = sessionPoolRef.current
      const { closed, nextActive } = pool.close(sessionId)
      if (!closed) return null
      signalSeal.unregisterSession(sessionId)
      void window.easyRemoteNative?.e2eEnd?.({ sessionId, role: 'controller' }).catch(() => {})
      closed.runtime.disposed = true
      closed.runtime.pendingSession = null
      if (closed.runtime.enterWatchdogTimer !== null) {
        window.clearTimeout(closed.runtime.enterWatchdogTimer)
        closed.runtime.enterWatchdogTimer = null
      }
      for (const t of closed.runtime.keyframeKickTimers) {
        window.clearTimeout(t)
      }
      closed.runtime.keyframeKickTimers = []
      if (closed.runtime.nativeMediaTransport) {
        closed.runtime.nativeMediaTransport.close()
        closed.runtime.nativeMediaTransport = null
      }
      if (options?.sendRemoteClose && closed.session.remoteClientId) {
        const remoteId = closed.session.remoteClientId
        const slotClient = closed.runtime.signalClient || signalingRef.current
        if (closed.runtime.virtualDisplayId !== null) {
          slotClient
            ?.requestRpc(remoteId, 'system:remove_virtual_display', {
              displayId: closed.runtime.virtualDisplayId,
            })
            .catch(() => {})
        }
        if (closed.session.privacyMode !== 'off') {
          slotClient
            ?.requestRpc(remoteId, 'system:privacy_screen', { mode: 'off' })
            .catch(() => {})
        }
        if (closed.session.remoteMute) {
          slotClient?.requestRpc(remoteId, 'system:mute', { muted: false }).catch(() => {})
        }
        if (options.lockHost ?? closed.session.autoLockOnDisconnect) {
          closed.runtime.rtc.sendControl({ type: 'SimpleAction.lockScreen' })
        }
        slotClient?.send({
          type: 'session:close',
          toClientId: remoteId,
          sessionId: closed.sessionId,
          lockHost: Boolean(options.lockHost ?? closed.session.autoLockOnDisconnect),
        })
      }
      if (options?.kickedOut) {
        closed.runtime.rtc.markKickedOut()
      } else {
        closed.runtime.rtc.cleanup()
      }
      if (!nextActive) {
        closeSessionFsm(options?.reason || 'session_closed')
      }
      syncActiveSlotToUi()
      if (options?.toastMessage) {
        pushToast(options.toastType || 'info', options.toastMessage)
      }
      return closed
    },
    [closeSessionFsm, pushToast, syncActiveSlotToUi]
  )
  e2eControllerMismatchRef.current = (sessionId: string, reason: string) => {
    teardownControllerSlot(sessionId, {
      sendRemoteClose: true,
      reason: 'e2e_mismatch',
      toastMessage: e2eFailureMessage(reason),
      toastType: 'error',
    })
  }

  const switchActiveSession = useCallback(
    (sessionId: string) => {
      const pool = sessionPoolRef.current
      const target = pool.switchTo(sessionId)
      if (!target) return
      if (target.session.minimized) {
        pool.updateSession(sessionId, { minimized: false })
      }
      syncActiveSlotToUi()
      if (target.runtime.connectionState === 'connected') {
        transitionSessionFsm(
          target.session.highSpeedTransit
            ? REMOTE_SESSION_STATES.STREAMING_TURN
            : REMOTE_SESSION_STATES.STREAMING_P2P,
          { source: 'tab_switch', sessionId }
        )
      }
      target.runtime.rtc.sendControl({ type: 'cursor:query' })
    },
    [syncActiveSlotToUi, transitionSessionFsm]
  )

  const openDirectMediaTransport = useCallback(
    (sessionId: string, highSpeedTransit: boolean): { hostWsUrl: string; mediaTunnelId: string; encrypted: boolean } | null => {
      try {
        const pool = sessionPoolRef.current
        const targetSlot = sessionId ? pool.get(sessionId) : pool.getActive()
        const resolvedSessionId = targetSlot?.sessionId || sessionId || ''
        closeDirectMediaTransport(resolvedSessionId || undefined)
        const activeRtc = targetSlot?.runtime.rtc ?? rtcRef.current
        if (!highSpeedTransit && activeRtc?.getTransportPath() !== 'relay-tcp') return null
        const cleanSess =
          String(resolvedSessionId || Date.now())
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 32) || String(Date.now())
        const mediaTunnelId = `media_${cleanSess}_${String(Date.now()).slice(-6)}`
        // D3a: the WS tunnel exists only on the authority hub. A LAN device endpoint (LocalLanHost) has no tunnel
        // route and would treat the socket as signaling, so frames from the host would never arrive.
        const sigUrl = resolveAuthorityTunnelBase(settingsRef.current)
        if (!sigUrl) return null
        // Our own credentials go only on our own socket (and only to the authority hub). The host's URL is sent to the
        // peer device, so it is bare: the host attaches its own credentials (attachOwnTunnelCredentials).
        const ctrlWsUrl = buildTunnelWsUrl(sigUrl, mediaTunnelId, 'controller')
        const hostWsUrl = buildBareTunnelWsUrl(sigUrl, mediaTunnelId, 'host')

        const transport = new NativeMediaTransportClient()
        // Y1 L3: on a bound session the tunnel carries AES-GCM records keyed from the session key.
        const bound = Boolean(targetSlot && (targetSlot.session.identityLevel || 'unverified') !== 'unverified')
        const native = window.easyRemoteNative
        if (bound && native?.e2eKeys) {
          transport.enableDecryption(
            native.e2eKeys({ sessionId: resolvedSessionId, role: 'controller', purpose: 'tunnel', tunnelId: mediaTunnelId }).then((k) => {
              const dir = k?.ok ? (k.h2c as E2eDirKeys | undefined) : undefined
              if (!dir) throw new Error(k?.reason || 'e2e_keys_unavailable')
              return createOpenerWeb({ key: dir.key, prefix: dir.prefix, tunnelId: mediaTunnelId, dir: 'h2c' })
            })
          )
        }
        transport.connect(
          ctrlWsUrl,
          (pkt) => {
            deliverNativePacket(pkt, 'tunnel', resolvedSessionId || undefined)
          },
          (connected) => {
            if (!connected && resolvedSessionId) {
              const slotNow = pool.get(resolvedSessionId)
              if (slotNow?.session.nativeDirectMedia) {
                updateControllerSlotSession(resolvedSessionId, { nativeDirectMedia: false })
              }
            }
          }
        )
        if (targetSlot) {
          targetSlot.runtime.nativeMediaTransport = transport
        }
        if (!resolvedSessionId || pool.activeSessionId === resolvedSessionId) {
          nativeMediaTransportRef.current = transport
        }
        return { hostWsUrl, mediaTunnelId, encrypted: transport.encrypted }
      } catch {
        return null
      }
    },
    [buildBareTunnelWsUrl, buildTunnelWsUrl, closeDirectMediaTransport, deliverNativePacket, updateControllerSlotSession]
  )
  const remoteTermListenersRef = useRef<Set<(payload: { termId: string; data: string }) => void>>(
    new Set()
  )
  const remoteTermExitListenersRef = useRef<Set<(payload: { termId: string; code: number }) => void>>(
    new Set()
  )
  const remoteChromeFrameListenersRef = useRef<
    Set<
      (payload: {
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
    >
  >(new Set())
  const remoteChromeStateListenersRef = useRef<
    Set<(payload: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void>
  >(new Set())
  const remoteChromeStoppedListenersRef = useRef<Set<(payload: { reason?: string; code?: number }) => void>>(
    new Set()
  )
  const remotePluginFrameListenersRef = useRef<
    Set<
      (payload: {
        pluginId?: string
        sessionId: string
        targetId?: string
        dataUrl: string
        width: number
        height: number
        frameSeq?: number
        ts?: number
      }) => void
    >
  >(new Set())
  const remotePluginTermListenersRef = useRef<
    Set<(payload: { pluginId?: string; sessionId: string; data: string }) => void>
  >(new Set())
  const remotePluginStateListenersRef = useRef<
    Set<(payload: { pluginId?: string; sessionId: string; [key: string]: any }) => void>
  >(new Set())
  const remotePluginStoppedListenersRef = useRef<
    Set<(payload: { pluginId?: string; sessionId: string; reason?: string }) => void>
  >(new Set())

  useEffect(() => {
    activeSessionRef.current = activeSession
  }, [activeSession])

  useEffect(() => {
    localAbilityMapRef.current = localAbilityMap
  }, [localAbilityMap])

  // Sync Electron native system info OR Web runtime environment telemetry
  useEffect(() => {
    const bridge = window.easyRemoteNative
    if (!bridge) {
      const ua = (typeof navigator !== 'undefined' ? navigator.userAgent : '').toLowerCase()
      const webOs: DeviceOS = ua.includes('win') ? 'windows' : ua.includes('linux') ? 'linux' : 'macos'
      const osLabel =
        webOs === 'windows'
          ? 'Windows · 浏览器工作台'
          : webOs === 'linux'
            ? 'Linux · 浏览器工作台'
            : 'macOS · 浏览器工作台'
      const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
        ? `${navigator.hardwareConcurrency} 逻辑核心`
        : 'Web 运行时'
      const memGb = typeof navigator !== 'undefined' ? (navigator as any).deviceMemory : undefined
      const screenRes =
        typeof window !== 'undefined' && window.screen?.width && window.screen?.height
          ? `${window.screen.width}×${window.screen.height}`
          : '1920×1080'

      setStaticDevices((prev) =>
        prev.map((d) =>
          d.isLocal
            ? {
                ...d,
                codeId: localCodeId,
                os: d.os || webOs,
                monitors:
                  d.monitors.length > 0
                    ? d.monitors
                    : [{ id: 'm-web-1', name: '当前主显示器', resolution: screenRes, refreshRate: 60, isPrimary: true }],
                specs: {
                  cpu: d.specs.cpu === '检测中...' ? cores : d.specs.cpu,
                  gpu: d.specs.gpu === '检测中...' ? 'WebGL 硬件合成' : d.specs.gpu,
                  memory: d.specs.memory === '检测中...' ? (memGb ? `${memGb} GB+` : '浏览器托管') : d.specs.memory,
                  networkCard: d.specs.networkCard === '检测中...' ? 'WebRTC P2P' : d.specs.networkCard,
                  osVersion: d.specs.osVersion === '检测中...' ? osLabel : d.specs.osVersion,
                },
              }
            : d
        )
      )
      return
    }
    let syncedTokenOnBoot = false
    const tryAutoSyncToken = () => {
      if (syncedTokenOnBoot || String(settingsRef.current.signalingToken || '').trim()) return
      syncedTokenOnBoot = true
      bridge.syncRelayToken?.().then((tokRes) => {
        if (tokRes?.ok && tokRes.token) {
          setSettings((prev) => ({
            ...prev,
            signalingToken: prev.signalingToken || tokRes.token!,
          }))
        }
      }).catch(() => {})
    }

    bridge.loadConfig?.().then((res) => {
      if (res?.ok && res.config && Object.keys(res.config).length > 0) {
        const querySignal = new URLSearchParams(window.location.search).get('signal')
        setSettings((prev) =>
          normalizeBackboneSettings({
            ...prev,
            ...res.config,
            account: {
              ...DEFAULT_SETTINGS.account,
              ...(prev.account || {}),
              ...(res.config.account || {}),
            },
            ...(querySignal ? { signalingUrl: querySignal } : {}),
            clientSecurityLockUnlocked: !res.config.clientSecurityLockEnabled,
          })
        )
      }
      if (!String(res?.config?.signalingToken || '').trim()) {
        tryAutoSyncToken()
      }
      setConfigLoaded(true)
    }).catch(() => {
      tryAutoSyncToken()
      setConfigLoaded(true)
    })

    if (bridge.peerGetIdentity) {
      bridge
        .peerGetIdentity()
        .then((res) => {
          if (!res?.ok) return
          if (res.publicKeyHex) {
            setDeviceIdentity({ publicKeyHex: res.publicKeyHex, fingerprint: res.fingerprint })
          }
          if (Array.isArray(res.directEndpoints)) setDirectEndpoints(res.directEndpoints)
          if (res.workspace) setWorkspaceCa(res.workspace)
        })
        .catch(() => {})
    }
    if (bridge.peerListTrusted) {
      bridge
        .peerListTrusted()
        .then((res) => {
          if (res?.ok && Array.isArray(res.peers)) setTrustedPeers(res.peers)
        })
        .catch(() => {})
    }
    if (bridge.peerListEndpoints) {
      bridge
        .peerListEndpoints()
        .then((res) => {
          if (res?.ok && Array.isArray(res.records)) setKnownPeerEndpoints(res.records)
        })
        .catch(() => {})
    }
    if (bridge.tailscaleGetStatus) {
      bridge
        .tailscaleGetStatus({ polarisPort: 9446, probePolaris: false, timeoutMs: 1200 })
        .then((res) => {
          if (res?.ok) setTailscaleStatus(res)
        })
        .catch(() => {})
    }
    if (bridge.lanHostStatus) {
      bridge
        .lanHostStatus()
        .then((res) => {
          if (res?.ok) setLanHostStatus(res)
        })
        .catch(() => {})
    }

    bridge.getSystemInfo().then((info) => {
      setAccessibilityTrusted(info.accessibilityTrusted)
      accessibilityTrustedRef.current = Boolean(info.accessibilityTrusted)
      const granted = info.screenRecordingStatus === 'granted'
      setScreenRecordingGranted(granted)
      screenRecordingGrantedRef.current = granted
      if (info.abilityMap) setLocalAbilityMap(info.abilityMap)
      if (info.deviceIdentity?.publicKeyHex) setDeviceIdentity(info.deviceIdentity)
      if (Array.isArray(info.directEndpoints) && info.directEndpoints.length > 0) {
        setDirectEndpoints((prev) => (prev.length > 0 ? prev : info.directEndpoints!))
      }
      if (info.defaultSignalingUrl) {
        const hasBuildCloudDefault = Boolean(String(import.meta.env.VITE_DEFAULT_SIGNALING_URL || '').trim())
        setSettings((prev) => {
          const curUrl = String(prev.signalingUrl || '').trim()
          if (!curUrl || (curUrl === DEFAULT_LOCAL_SIGNALING_URL && !hasBuildCloudDefault)) {
            return { ...prev, signalingUrl: info.defaultSignalingUrl! }
          }
          return prev
        })
      }
      setStaticDevices((prev) =>
        prev.map((d) =>
          d.isLocal
            ? {
                ...d,
                name: info.hostname || d.name,
                codeId: localCodeId,
                os: info.os,
                ip: info.ip,
                macAddress: info.macAddress || d.macAddress,
                monitors: info.monitors.length > 0 ? info.monitors : d.monitors,
                specs: {
                  ...d.specs,
                  cpu: info.cpu,
                  memory: info.memory,
                  networkCard: info.networkCard,
                  osVersion: info.osVersion,
                },
              }
            : d
        )
      )
    })
  }, [localCodeId])

  // Sync preventSleep, closeAction, autoStart & proxy settings to Electron
  useEffect(() => {
    const ice = toRtcIceServers(settings.customRelayServers || [])
    const prefer = settings.preferCustomRelayFirst !== false
    for (const slot of sessionPoolRef.current.list()) {
      slot.runtime.rtc.setCustomRelayServers(ice, prefer)
    }
    hostRtcRef.current?.setCustomRelayServers(ice, prefer)
    if (activeHostRtcRef.current && activeHostRtcRef.current !== hostRtcRef.current) {
      activeHostRtcRef.current.setCustomRelayServers(ice, prefer)
    }
  }, [settings.customRelayServers, settings.preferCustomRelayFirst])

  useEffect(() => {
    const s = settingsRef.current
    const rtcs = new Set<WebRTCSessionManager>()
    for (const slot of sessionPoolRef.current.list()) rtcs.add(slot.runtime.rtc)
    if (hostRtcRef.current) rtcs.add(hostRtcRef.current)
    if (activeHostRtcRef.current) rtcs.add(activeHostRtcRef.current)
    rtcs.forEach((rtc) => applyRtcPathPolicy(rtc, s))
  }, [settings.udpPolicyOverride, settings.turnRelayEnabled])

  useEffect(() => {
    window.easyRemoteNative?.setPreventSleep(settings.preventSleep !== 'never')
  }, [settings.preventSleep])

  useEffect(() => {
    window.easyRemoteNative?.setCloseAction?.(settings.closeAction).catch(() => {})
  }, [settings.closeAction])

  useEffect(() => {
    window.easyRemoteNative
      ?.updateTrayStatus?.({
        online: signalingConnected,
        localId: localCodeId || '',
        activeControlledCount: controlledSessionsView.length,
        activeControllingCount: openSessions.length,
      })
      .catch(() => {})
  }, [signalingConnected, localCodeId, controlledSessionsView.length, openSessions.length])

  useEffect(() => {
    const applyLowPower = (lowPower: boolean) => {
      appLowPowerRef.current = lowPower
      primaryClientRef.current?.setLowPowerMode(lowPower)
      peerPoolRef.current?.setLowPowerMode(lowPower)
    }
    const unsubPower = window.easyRemoteNative?.onAppPowerState?.((state) => {
      applyLowPower(Boolean(state?.lowPower))
    })
    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return
      const slots = sessionPoolRef.current.list()
      const hasSession = slots.length > 0 || controlledSessionsRef.current.length > 0
      const hidden = document.visibilityState !== 'visible'
      applyLowPower(!hasSession && hidden)
      if (!hidden && slots.length > 0) {
        const client = signalingRef.current
        if (client && !client.connected) {
          client.connect()
        }
        for (const slot of slots) {
          const slotClient = slot.runtime.signalClient || client
          if (slotClient && !slotClient.connected) {
            slotClient.connect()
          }
          if (
            slot.session.remoteClientId &&
            (!slot.runtime.rtc.isConnected() || slot.runtime.rtc.getTransportPath() === 'relay-tcp') &&
            slotClient?.connected
          ) {
            slot.runtime.pendingSession = {
              sessionId: slot.sessionId,
              remoteClientId: slot.session.remoteClientId,
            }
            slotClient.send({
              type: 'session:resume',
              sessionId: slot.sessionId,
              toClientId: slot.session.remoteClientId,
            })
          }
        }
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      unsubPower?.()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  useEffect(() => {
    if (!signalingConnected) return
    const timer = window.setInterval(() => {
      const activeSlots = sessionPoolRef.current.list()
      if (activeSlots.length === 0 && controlledSessionsRef.current.length === 0) {
        return
      }
      for (const slot of activeSlots) {
        slot.runtime.rtc.prefetchIceCredentials(true).catch(() => {})
      }
      if (controlledSessionsRef.current.length > 0) {
        hostRtcRef.current?.prefetchIceCredentials(true).catch(() => {})
      }
    }, 9.5 * 60 * 1000)
    return () => window.clearInterval(timer)
  }, [signalingConnected])

  useEffect(() => {
    const q = activeSession?.quality || 'hd'
    const tierCap = q === 'original' ? 25 : q === 'speed' ? 6 : 16
    const locked = Boolean(activeSession?.customBitrateEnabled)
    const cfg = {
      enabled: !locked,
      maxMbps: locked ? activeSession?.customBitrateMbps || tierCap : tierCap,
    }
    rtcRef.current?.setSoftBweConfig(cfg)
    hostRtcRef.current?.setSoftBweConfig(cfg)
  }, [
    activeSession?.sessionId,
    activeSession?.quality,
    activeSession?.customBitrateEnabled,
    activeSession?.customBitrateMbps,
  ])

  useEffect(() => {
    window.easyRemoteNative?.setAutoStart?.(settings.autoStart).catch(() => {})
  }, [settings.autoStart])

  useEffect(() => {
    window.easyRemoteNative?.applyProxy?.(settings).catch(() => {})
  }, [settings.proxyMode, settings.proxyHost, settings.proxyPort])

  // Sync custom privacy unlock shortcut to Electron main globalShortcut
  useEffect(() => {
    if (!settings.unlockPrivacyShortcut) return
    window.easyRemoteNative
      ?.setPrivacyUnlockShortcut?.(toElectronAccelerator(settings.unlockPrivacyShortcut))
      .catch(() => {})
  }, [settings.unlockPrivacyShortcut])

  // Bidirectional rich clipboard sync (text + image + file + lazy file_ref) during active sessions
  useEffect(() => {
    const bridge = window.easyRemoteNative
    if (!bridge?.setClipboardSync) return
    const enabled = Boolean(activeSession?.clipboardSync)
    bridge.setClipboardSync(enabled).catch(() => {})
    if (!enabled) return
    const unsubClip = bridge.onClipboardChanged?.((clip) => {
      if (!clip?.text && !clip?.pngBase64 && !clip?.fileBase64 && !(clip?.kind === 'file_ref' && clip?.filePath)) return
      const targetId = activeSessionRef.current?.remoteClientId || activeHostPeerIdRef.current
      if (!targetId) return
      const payload = {
        type: 'clipboard:sync',
        kind: clip.kind || 'text',
        sourceClientId: clientId,
        text: clip.text,
        pngBase64: clip.pngBase64,
        filePath: clip.filePath,
        fileName: clip.fileName,
        fileBase64: clip.fileBase64,
        sizeBytes: clip.sizeBytes,
        ts: Date.now(),
      }
      const ch = payload.kind === 'text' || payload.kind === 'file_ref' ? STREAMER_CHANNELS.TEXT : STREAMER_CHANNELS.BINARY
      if (activeSessionRef.current?.remoteClientId) {
        if (!rtcRef.current?.sendChannelDirect(ch, payload)) {
          const activeSlotClient =
            sessionPoolRef.current.getActive()?.runtime.signalClient || signalingRef.current
          activeSlotClient?.send({
            type: 'relay:channel',
            toClientId: targetId,
            channel: ch,
            payload,
          })
        }
      } else if (!hostRtcRef.current?.sendChannelDirect(ch, payload)) {
        ;(activeHostSignalClientRef.current || signalingRef.current)?.send({
          type: 'relay:channel',
          toClientId: targetId,
          channel: ch,
          payload,
        })
      }
    })
    return () => {
      unsubClip?.()
      bridge.setClipboardSync(false).catch(() => {})
    }
  }, [activeSession?.clipboardSync, activeSession?.sessionId])

  // Initialize Signaling + WebRTC Manager
  useEffect(() => {
    const accTokRaw = settings.account?.loggedIn ? settings.account.token || '' : ''
    const initialAuthority = isAuthoritySignalingUrl(settings.signalingUrl, settings)
    const client = new SignalingClient(
      settings.signalingUrl,
      initialAuthority ? settings.signalingToken || '' : '',
      initialAuthority ? accTokRaw : ''
    )
    client.setCredentialPolicy({
      accountToken: initialAuthority,
      assistCode: initialAuthority,
    })
    const hostRtc = new WebRTCSessionManager(client)
    hostRtc.setBindingHooks(makeSdpBindingHooks((sid, reason) => e2eHostMismatchRef.current?.(sid, reason)))
    if (preferredStunUrlsRef.current.length > 0) {
      hostRtc.setPreferredStunServers(preferredStunUrlsRef.current)
    }
    const initialCustomRelays = toRtcIceServers(settings.customRelayServers || [])
    const initialPreferCustom = settings.preferCustomRelayFirst !== false
    hostRtc.setCustomRelayServers(initialCustomRelays, initialPreferCustom)
    applyRtcPathPolicy(hostRtc, settings)
    const iceEndpoint = resolveAuthorityIceEndpoint(settings)
    authorityIceEndpointRef.current = iceEndpoint
    if (iceEndpoint) hostRtc.setAuthorityIceEndpoint(iceEndpoint.httpBase, iceEndpoint.relayTok, iceEndpoint.accTok)
    signalingRef.current = client
    primaryClientRef.current = client
    hostRtcRef.current = hostRtc
    activeHostSignalClientRef.current = client
    activeHostRtcRef.current = hostRtc
    const peerPool = new PeerTransportPool({
      // The pool carries direct / LAN links and never sends credentials, so it must not dial the authority hub:
      // the primary client already covers it, and a credential-less socket there only collects 4001s.
      refuseUrl: (url) => isAuthorityHubOrigin(url, settingsRef.current),
      onPeerMessage: (msg, sourceClient) => {
        void controllerMsgHandlerRef.current?.(msg, sourceClient)
      },
      onPoolChange: (entries) => {
        setPeerPoolEntries(entries)
      },
    })
    if (localRegisterPayloadRef.current) {
      peerPool.setRegisterPayload(localRegisterPayloadRef.current as any)
    }
    peerPoolRef.current = peerPool

    const unsubMedia = window.easyRemoteNative?.onMediaPacket?.((pkt) => {
      const ss = secondScreenRef.current
      if (pkt.packetType === 5) {
        if (pkt.status?.event === 'accessibility_untrusted') {
          setAccessibilityTrusted(false)
          pushToast('error', 'Mac 未授予 Electron「辅助功能」权限，触控无法操作桌面，请开启权限')
          return
        }
        if (ss.active && ss.token && pkt.streamId === `ss_${ss.token}` && pkt.status && pkt.status.ok === false) {
          const errText = String(pkt.status.error || 'native_capture_failed')
          console.warn('[SecondScreen] native media stream failed:', errText)
          if (secondScreenWatchdogRef.current !== null) {
            window.clearTimeout(secondScreenWatchdogRef.current)
            secondScreenWatchdogRef.current = null
          }
          window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${ss.token}`).catch(() => {})
          void startSecondScreenFallbackRef.current?.(
            ss.token,
            ss.virtualDisplayId || 0,
            ss.width || 1280,
            ss.height || 720,
            ss.frameRate || 60
          )
        }
        if (pkt.status && pkt.status.ok === false) {
          if (
            pkt.streamId === 'main-remote' ||
            (activeHostNativeStreamIdRef.current && pkt.streamId === activeHostNativeStreamIdRef.current)
          ) {
            console.warn(
              '[NativeMedia] main-remote stream exited unexpectedly, resuming WebRTC fallback video:',
              pkt.status.error || pkt.status.event || 'unknown'
            )
            activeHostNativeStreamIdRef.current = null
            void hostRtc.setHostVideoPaused(false)
          } else if (
            pkt.streamId === 'main-audio' ||
            (activeHostAudioStreamIdRef.current && pkt.streamId === activeHostAudioStreamIdRef.current)
          ) {
            activeHostAudioStreamIdRef.current = null
          }
        }
        return
      }
      if (pkt.packetType === 6) {
        if (ss.active && ss.token && pkt.streamId === `ss_${ss.token}`) {
          if (secondScreenWatchdogRef.current !== null) {
            window.clearTimeout(secondScreenWatchdogRef.current)
            secondScreenWatchdogRef.current = null
          }
          const cnt = Number(pkt.framesSent || secondScreenFramesRef.current + 1)
          secondScreenFramesRef.current = cnt
          setSecondScreen((prev) =>
            prev.active && prev.token === ss.token
              ? { ...prev, framesSent: cnt, captureEngine: 'native', lastError: undefined }
              : prev
          )
        }
        return
      }
      if (ss.active && ss.token && pkt.streamId === `ss_${ss.token}`) {
        if (secondScreenWatchdogRef.current !== null) {
          window.clearTimeout(secondScreenWatchdogRef.current)
          secondScreenWatchdogRef.current = null
        }
        secondScreenFramesRef.current += 1
        const nextCount = secondScreenFramesRef.current
        if (nextCount === 1 || nextCount % 15 === 0) {
          setSecondScreen((prev) =>
            prev.active && prev.token === ss.token
              ? { ...prev, framesSent: nextCount, captureEngine: 'native', lastError: undefined }
              : prev
          )
        }
        ;(secondScreenClientRef.current?.() || client).send({
          type: 'second_screen:frame',
          token: ss.token,
          packetType: pkt.packetType,
          codecId: pkt.codecId,
          timestampMs: pkt.timestampMs,
          base64: pkt.base64,
        })
        return
      }
      const target = activeHostPeerIdRef.current
      if (target && (pkt.streamId === 'main-remote' || pkt.streamId === 'main-audio')) {
        const targetHostRtc = activeHostRtcRef.current || hostRtc
        let sentDirect = false
        const bytes =
          pkt.bytes ||
          (pkt.base64 && targetHostRtc.isMediaVideoConnected()
            ? Uint8Array.from(atob(pkt.base64), (ch) => ch.charCodeAt(0))
            : undefined)
        if (bytes && bytes.byteLength > 0) {
          sentDirect =
            targetHostRtc === hostRtc
              ? hostRtc.sendBinaryMediaFrame(
                  pkt.packetType,
                  pkt.codecId,
                  pkt.timestampMs,
                  bytes,
                  pkt.streamId
                )
              : targetHostRtc.sendBinaryMediaFrame(
                  pkt.packetType,
                  pkt.codecId,
                  pkt.timestampMs,
                  bytes,
                  pkt.streamId
                )
        } else {
          sentDirect = targetHostRtc.sendChannelDirect(STREAMER_CHANNELS.BINARY, {
            type: 'dc:media_packet',
            streamId: pkt.streamId,
            packetType: pkt.packetType,
            codecId: pkt.codecId,
            timestampMs: pkt.timestampMs,
            base64: pkt.base64,
          })
        }
        if (!sentDirect) {
          const targetSig = activeHostSignalClientRef.current || client
          const rtcPath = targetHostRtc.getTransportPath()
          const allowWsFallback =
            pkt.streamId === 'main-audio' ||
            rtcPath === 'relay-tcp' ||
            (pkt.packetType === 1 &&
              !targetHostRtc.isMediaVideoConnected() &&
              Date.now() - lastFallbackIdrAtRef.current >= 1500)
          if (allowWsFallback && targetSig.getBufferedAmount() < 512 * 1024) {
            if (pkt.packetType === 1 && pkt.streamId === 'main-remote') {
              lastFallbackIdrAtRef.current = Date.now()
            }
            const base64Payload = pkt.base64 || (pkt.bytes ? uint8ToBase64(pkt.bytes) : '')
            targetSig.send({
              type: 'relay:media_packet',
              toClientId: target,
              packetType: pkt.packetType,
              codecId: pkt.codecId,
              timestampMs: pkt.timestampMs,
              base64: base64Payload,
            })
          }
        }
      }
    })

    const stopHostAuxLoops = () => {
      if (cursorPollTimerRef.current !== null) {
        window.clearInterval(cursorPollTimerRef.current)
        cursorPollTimerRef.current = null
      }
      lastCursorHashRef.current = ''
      activeHostShowsCursorRef.current = false
      if (activeHostNativeStreamIdRef.current) {
        window.easyRemoteNative?.stopNativeMediaStream?.(activeHostNativeStreamIdRef.current).catch(() => {})
        activeHostNativeStreamIdRef.current = null
      }
      if (activeHostAudioStreamIdRef.current) {
        window.easyRemoteNative?.stopNativeMediaStream?.(activeHostAudioStreamIdRef.current).catch(() => {})
        activeHostAudioStreamIdRef.current = null
      }
      hostRtc.setHostVideoPaused(false)
    }

    const startHostCursorAndAudio = (peerClientId: string) => {
      if (cursorPollTimerRef.current !== null) window.clearInterval(cursorPollTimerRef.current)
      lastCursorHashRef.current = ''
      const bridge = window.easyRemoteNative
      if (!bridge) return

      // Start 48kHz CoreAudio system audio loopback stream automatically when TCC is granted
      const gen = hostSessionGenRef.current
      if (activeHostNativeStreamIdRef.current) {
        void hostRtc.setHostVideoPaused(true)
      } else if (screenRecordingGrantedRef.current && !activeHostAudioStreamIdRef.current) {
        bridge
          .startNativeMediaStream?.({
            streamId: 'main-audio',
            displayId: 0,
            audioOnly: true,
            captureAudio: true,
          })
          .then((r) => {
            if (!r?.ok) return
            if (hostSessionGenRef.current !== gen || activeHostPeerIdRef.current !== peerClientId) {
              void bridge.stopNativeMediaStream?.('main-audio').catch(() => {})
              return
            }
            activeHostAudioStreamIdRef.current = 'main-audio'
          })
          .catch(() => {})
      }

      // 200ms dynamic cursor shape & visibility synchronization with FNV-1a deduplication
      let cursorPollBusy = false
      cursorPollTimerRef.current = window.setInterval(async () => {
        if (cursorPollBusy || activeHostPeerIdRef.current !== peerClientId) return
        cursorPollBusy = true
        try {
          const res = await bridge.injectInput({
            type: 'get_cursor_info',
            lastHash: lastCursorHashRef.current,
          })
          if (res?.changed && res.shapeHash && (res.pngBase64 || res.visible === false)) {
            lastCursorHashRef.current = res.shapeHash
            hostRtc.sendControl({
              type: 'cursor:shape',
              shapeHash: res.shapeHash,
              hotspotX: res.hotspotX || 0,
              hotspotY: res.hotspotY || 0,
              width: res.width || 16,
              height: res.height || 16,
              pngBase64: res.pngBase64 || '',
              visible: res.visible !== false,
            })
          }
        } catch {
          // ignore cursor poll failure
        } finally {
          cursorPollBusy = false
        }
      }, 60)
    }

    // A native engine stream is left where it is: restarting it here would drop the direct-tunnel / E2E settings
    // it was started with. It picks the mirrored display when the controller starts it after creating the display.
    const retargetHostCaptureToCurrentDisplay = async () => {
      const rtc = activeHostRtcRef.current || hostRtc
      if (rtc.hostCaptureActive) await rtc.switchHostCaptureDisplay().catch(() => {})
    }

    const executeHostRpcUngated = createHostRpcHandler({
      termOwnerMapRef,
      chromeOwnerClientIdRef,
      portOwnerMapRef,
      pluginSessionOwnerMapRef,
      settingsRef,
      activeHostDisplayIndexRef,
      activeHostAudioStreamIdRef,
      activeHostNativeStreamIdRef,
      activeHostShowsCursorRef,
      screenRecordingGrantedRef,
      activeHostPeerIdRef,
      activeHostSessionIdRef,
      isAuthorizedSnapshotPeer: (fromCid) =>
        devicesRef.current.some(
          (d) => d.isLivePeer && d.clientId === fromCid && Boolean(d.isSameAccount)
        ),
      onNativeVideoActive: (active) => (activeHostRtcRef.current || hostRtc).setHostVideoPaused(active),
      onPrivacyScreenChanged: (mode) => {
        hostSessionPolicyRef.current.privacyActive = mode !== 'off'
      },
      onSystemMuteChanged: (muted) => {
        hostSessionPolicyRef.current.mutedByRemote = muted
      },
      onVirtualDisplayCreated: (displayId, info) => {
        if (!hostSessionPolicyRef.current.virtualDisplayIds.includes(displayId)) {
          hostSessionPolicyRef.current.virtualDisplayIds.push(displayId)
        }
        // The desktop now lives on this display: a stream that is already running moves onto it. (Created before
        // the offer, the offer picks it up by itself.)
        if (info?.mirrored) void retargetHostCaptureToCurrentDisplay()
      },
      onVirtualDisplayRemoved: (displayId) => {
        hostSessionPolicyRef.current.virtualDisplayIds =
          hostSessionPolicyRef.current.virtualDisplayIds.filter((id) => id !== displayId)
      },
      // One display per controller: a new one replaces what this session made before (a phone recreating it).
      releaseSessionVirtualDisplays: () => releaseSessionVirtualDisplaysRef.current(),
      isSessionVirtualDisplay: (displayId) => hostSessionPolicyRef.current.virtualDisplayIds.includes(displayId),
      // The display kept its id but not its size: the running capture is re-acquired at the new size.
      onVirtualDisplayModeSwitched: (_displayId, info) => {
        if (info.mirrored) void retargetHostCaptureToCurrentDisplay()
      },
      onLanActivity: (action, fromCid, detail) => {
        const who = devicesRef.current.find((d) => d.clientId === fromCid)?.name || '远端设备'
        pushToast(
          'info',
          action === 'scan'
            ? `「${who}」正在扫描本机所在的局域网（NAS 控制）`
            : action === 'mount'
              ? `「${who}」通过本机挂载了 NAS 共享「${detail || ''}」`
              : `「${who}」通过本机向局域网设备发送了唤醒包`
        )
      },
      buildTunnelWsUrl,
      attachOwnTunnelCredentials,
    })
    // D2a: a view-only controller reaches only the stream-related RPCs; files, terminal, apps and system stay closed.
    const executeHostRpc: typeof executeHostRpcUngated = (action, payload, fromClientId, reply, via = 'signal') => {
      if (!isRpcAllowed(hostPermissionFor(fromClientId), action)) {
        reply(false, '仅观看权限不允许此操作')
        return Promise.resolve()
      }
      return executeHostRpcUngated(action, payload, fromClientId, reply, via)
    }
    hostRpcExecutorRef.current = executeHostRpc
    hostStopAuxLoopsRef.current = stopHostAuxLoops
    hostCursorStartRef.current = startHostCursorAndAudio

    const handleIncomingControl = async (msg: Record<string, any>, peerClientId?: string) => {
      // D2a: from a view-only controller only stream choices get through; input, clipboard and system actions drop.
      if (!isControlAllowed(hostPermissionFor(peerClientId), msg)) return
      if (msg.type === 'request_keyframe') {
        if (peerClientId && peerClientId === activeHostPeerIdRef.current) {
          ;(activeHostRtcRef.current || hostRtc).requestMediaKeyframe()
        }
        return
      }
      if (msg.type === 'SimpleAction.setHostCursorCapture') {
        const showsCursor = Boolean(msg.showsCursor)
        activeHostShowsCursorRef.current = showsCursor
        window.easyRemoteNative
          ?.reconfigureNativeMediaStream?.('main-remote', { showsCursor })
          .catch(() => {})
        return
      }
      if (msg.type === 'term:output') {
        for (const fn of remoteTermListenersRef.current) {
          fn({ termId: msg.termId, data: msg.data })
        }
        return
      }
      if (msg.type === 'term:exit') {
        for (const fn of remoteTermExitListenersRef.current) {
          fn({ termId: msg.termId, code: Number(msg.code ?? 0) })
        }
        return
      }
      if (msg.type === 'chrome:frame') {
        for (const fn of remoteChromeFrameListenersRef.current) {
          fn({
            targetId: msg.targetId,
            data: msg.data,
            width: msg.width,
            height: msg.height,
            ts: msg.ts,
            frameSeq: msg.frameSeq,
            droppedFrames: msg.droppedFrames,
            windowSize: msg.windowSize,
            inFlight: msg.inFlight,
            ackRttMs: msg.ackRttMs,
          })
        }
        return
      }
      if (msg.type === 'chrome:state') {
        for (const fn of remoteChromeStateListenersRef.current) {
          fn(msg as any)
        }
        return
      }
      if (msg.type === 'chrome:stopped') {
        for (const fn of remoteChromeStoppedListenersRef.current) {
          fn({ reason: msg.reason, code: msg.code })
        }
        return
      }
      if (msg.type === 'plugin:frame') {
        for (const fn of remotePluginFrameListenersRef.current) {
          fn(msg as any)
        }
        return
      }
      if (msg.type === 'plugin:terminal') {
        for (const fn of remotePluginTermListenersRef.current) {
          fn(msg as any)
        }
        return
      }
      if (msg.type === 'plugin:state') {
        for (const fn of remotePluginStateListenersRef.current) {
          fn(msg as any)
        }
        return
      }
      if (msg.type === 'plugin:stopped') {
        for (const fn of remotePluginStoppedListenersRef.current) {
          fn(msg as any)
        }
        return
      }
      if (msg.type === 'stream:reconfigure') {
        if (msg.switchHostDisplay && msg.width && msg.height && window.easyRemoteNative) {
          if (!hostSessionPolicyRef.current.originalDisplayMode) {
            const curModes = await window.easyRemoteNative
              .injectInput({
                type: 'list_display_modes',
                displayIndex: activeHostDisplayIndexRef.current,
              })
              .catch(() => null)
            const activeMode = Array.isArray(curModes?.modes)
              ? curModes.modes.find((m: any) => m?.active || m?.isCurrent || m?.current)
              : null
            if (activeMode?.width && activeMode?.height) {
              hostSessionPolicyRef.current.originalDisplayMode = {
                displayIndex: activeHostDisplayIndexRef.current,
                width: Number(activeMode.width),
                height: Number(activeMode.height),
                ...(activeMode.refreshRate ? { refreshRate: Number(activeMode.refreshRate) } : {}),
                ...(typeof activeMode.hiDPI === 'boolean' ? { hiDPI: activeMode.hiDPI } : {}),
              }
            }
          }
          await window.easyRemoteNative.injectInput({
            type: 'set_display_mode',
            width: Number(msg.width),
            height: Number(msg.height),
          })
        }
        const bweMbps = msg.maxBitrateMbps ?? msg.bitrateMbps
        await hostRtc.applyHostStreamConstraints({
          width: msg.width ? Number(msg.width) : undefined,
          height: msg.height ? Number(msg.height) : undefined,
          fps: msg.fps ? Number(msg.fps) : undefined,
          maxBitrateMbps: bweMbps ? Number(bweMbps) : undefined,
          followHost: Boolean(msg.followHost),
        })
        if (msg.quality || msg.fps) {
          hostRtc.configureRelayQuality(msg.quality || 'hd', Number(msg.fps || 30))
        }
        if (peerClientId && !msg.bweReason) {
          client.send({
            type: 'channel:event',
            toClientId: peerClientId,
            payload: {
              type: 'stream:reconfigured',
              width: msg.width,
              height: msg.height,
              fps: msg.fps,
            },
          })
        }
        return
      }

      if (msg.type === 'clipboard:sync') {
        const baseReceiveDir = (settingsRef.current.fileReceiveDir || '~/Downloads/EasyRemote')
          .trim()
          .replace(/\/+$/, '') || '~/Downloads/EasyRemote'
        const clipboardDir = `${baseReceiveDir}/Clipboard`
        if (msg.kind === 'image' && msg.pngBase64) {
          await window.easyRemoteNative?.clipboardWriteImage?.(msg.pngBase64)
        } else if (msg.kind === 'file' && msg.fileBase64) {
          const fname = msg.fileName || `clipboard_${Date.now()}.bin`
          const txId = `clip_${Date.now()}`
          const approxBytes = Math.floor((msg.fileBase64.length * 3) / 4)
          updatePasteFileTransfer({
            id: txId,
            fileName: fname,
            direction: 'download',
            progress: 40,
            speedMBps: 0,
            totalBytes: approxBytes,
            status: 'running',
            targetPath: clipboardDir,
          })
          try {
            await window.easyRemoteNative?.clipboardWriteFile?.({
              fileName: fname,
              base64: msg.fileBase64,
              targetDir: clipboardDir,
            })
            updatePasteFileTransfer({
              id: txId,
              fileName: fname,
              direction: 'download',
              progress: 100,
              speedMBps: 0,
              totalBytes: approxBytes,
              status: 'done',
              targetPath: clipboardDir,
            })
          } catch (err: any) {
            const detail = classifyFileWriteError(err)
            updatePasteFileTransfer({
              id: txId,
              fileName: fname,
              direction: 'download',
              progress: 0,
              speedMBps: 0,
              totalBytes: approxBytes,
              status: 'error',
              targetPath: clipboardDir,
              errorDetail: detail,
            })
            pushToast('error', `剪贴板文件写入失败：${detail}`)
          }
        } else if (msg.kind === 'file_ref' && msg.filePath) {
          const sourceId = peerClientId || msg.sourceClientId
          const fileName = msg.fileName || `clipboard_${Date.now()}.bin`
          const totalBytes = Number(msg.sizeBytes || 0)
          const pullKey = `${msg.filePath}:${totalBytes}`
          if (!clipboardPullSeenRef.current.has(pullKey)) {
            clipboardPullSeenRef.current.add(pullKey)
            if (!window.easyRemoteNative?.fsTransferInit || !sourceId) {
              pushToast('info', `对端复制了大文件 ${fileName}，请在桌面端或文件传输窗口拉取`)
            } else if (totalBytes > 200 * 1024 * 1024) {
              pushToast('warning', `剪贴板文件 ${fileName} 超过 200MB 自动拉取上限，请使用文件传输窗口`)
            } else {
              void (async () => {
                const toastTxId = `clip_ref_${Date.now()}`
                const startedAt = Date.now()
                try {
                  updatePasteFileTransfer({
                    id: toastTxId,
                    fileName,
                    direction: 'download',
                    progress: 2,
                    speedMBps: 0,
                    totalBytes,
                    status: 'running',
                    targetPath: clipboardDir,
                  })
                  const initRes = await window.easyRemoteNative!.fsTransferInit({
                    targetDir: clipboardDir,
                    fileName,
                    totalBytes,
                    conflict: 'rename',
                  })
                  if (initRes?.ok && !initRes.skipped) {
                    let offset = Number(initRes.offset || 0)
                    const chunkLen = 128 * 1024
                    while (offset < totalBytes) {
                      const chunkRes = await client.requestRpc<{
                        ok: boolean
                        eof: boolean
                        base64: string
                      }>(sourceId, 'fs:read_file', {
                        path: msg.filePath,
                        offset,
                        length: chunkLen,
                      })
                      if (!chunkRes?.ok || !chunkRes.base64) break
                      await window.easyRemoteNative!.fsTransferChunk({
                        transferId: initRes.transferId,
                        offset,
                        base64: chunkRes.base64,
                      })
                      const decodedBytes = Math.floor((chunkRes.base64.length * 3) / 4)
                      offset += Math.max(decodedBytes, 1)
                      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000)
                      const speed = Number((offset / 1048576 / elapsedSec).toFixed(1))
                      const pct = totalBytes > 0 ? Math.min(99, Math.round((offset / totalBytes) * 100)) : 99
                      updatePasteFileTransfer({
                        id: toastTxId,
                        fileName,
                        direction: 'download',
                        progress: pct,
                        speedMBps: speed,
                        totalBytes,
                        status: 'running',
                        targetPath: clipboardDir,
                      })
                      if (chunkRes.eof) break
                    }
                    const doneRes = await window.easyRemoteNative!.fsTransferComplete({
                      transferId: initRes.transferId,
                    })
                    updatePasteFileTransfer({
                      id: toastTxId,
                      fileName,
                      direction: 'download',
                      progress: 100,
                      speedMBps: 0,
                      totalBytes,
                      status: 'done',
                      targetPath: clipboardDir,
                    })
                    if (doneRes?.path) {
                      await window.easyRemoteNative!.clipboardWrite(doneRes.path)
                      pushToast('success', `剪贴板大文件已就绪：${fileName}（路径已写入剪贴板）`)
                    }
                  }
                } catch (err: any) {
                  const detail = classifyFileWriteError(err)
                  updatePasteFileTransfer({
                    id: toastTxId,
                    fileName,
                    direction: 'download',
                    progress: 0,
                    speedMBps: 0,
                    totalBytes,
                    status: 'error',
                    targetPath: clipboardDir,
                    errorDetail: detail,
                  })
                  pushToast('error', `剪贴板大文件拉取失败：${detail}`)
                }
              })()
            }
          }
        } else if (typeof msg.text === 'string') {
          await window.easyRemoteNative?.clipboardWrite?.(msg.text)
        }
        return
      }

      if (msg.type === 'transport:switch_relay') {
        hostRtc.switchToRelay('host')
        return
      }

      if (msg.type === 'SimpleAction.privacyScreen') {
        const privMode = msg.mode || 'off'
        hostSessionPolicyRef.current.privacyActive = privMode !== 'off'
        await window.easyRemoteNative?.setPrivacyScreen?.({
          mode: privMode,
          screensaverPreset: msg.screensaverPreset,
          customWallpaper: msg.customWallpaper,
        })
        return
      }

      if (msg.type === 'SimpleAction.muteAudio') {
        const muted = Boolean(msg.muted)
        hostSessionPolicyRef.current.mutedByRemote = muted
        await window.easyRemoteNative?.setSystemMute?.(muted)
        return
      }

      if (msg.type === 'SimpleAction.setAutoLock') {
        hostSessionPolicyRef.current.autoLockOnDisconnect = Boolean(msg.enabled)
        return
      }

      if (msg.type === 'SimpleAction.lockScreen') {
        await window.easyRemoteNative?.lockScreen?.()
        return
      }

      if (msg.type === 'SimpleAction.drawOverlay') {
        await window.easyRemoteNative?.drawOverlay?.({
          action: msg.action || 'stroke',
          stroke: msg.stroke,
        })
        return
      }

      if (msg.type === 'cursor:shape' && (msg.pngBase64 || msg.visible === false)) {
        const nextCursor: RemoteCursorShape = {
          shapeHash: msg.shapeHash || 'HIDDEN',
          hotspotX: Number(msg.hotspotX || 0),
          hotspotY: Number(msg.hotspotY || 0),
          width: Number(msg.width || 16),
          height: Number(msg.height || 16),
          pngBase64: msg.pngBase64 || '',
          visible: msg.visible !== false,
        }
        const ownerSlot = peerClientId
          ? sessionPoolRef.current.list().find((s) => s.session.remoteClientId === peerClientId)
          : sessionPoolRef.current.getActive()
        if (ownerSlot) {
          ownerSlot.runtime.remoteCursor = nextCursor
        }
        if (!ownerSlot || ownerSlot.sessionId === sessionPoolRef.current.activeSessionId) {
          setRemoteCursor(nextCursor)
        }
        return
      }

      if (msg.type === 'SimpleAction.selectDisplay') {
        const idx = Math.max(0, Number(msg.displayIndex || 0))
        activeHostDisplayIndexRef.current = idx
        await window.easyRemoteNative?.selectCaptureDisplay?.(idx)
        await hostRtc.switchHostCaptureDisplay().catch(() => {})
        if (activeHostNativeStreamIdRef.current && window.easyRemoteNative) {
          const src = await window.easyRemoteNative.getCaptureSourceId().catch(() => null)
          if (src?.displayId) {
            await window.easyRemoteNative.startNativeMediaStream({
              streamId: 'main-remote',
              displayId: src.displayId,
              width: src.width || 1920,
              height: src.height || 1080,
              fps: 60,
              bitrate: 18_000_000,
              codec: 'h264',
              showsCursor: activeHostShowsCursorRef.current,
              captureAudio: true,
            })
          }
        }
        return
      }

      if (window.easyRemoteNative && typeof msg.type === 'string') {
        const cmdWithDisplay =
          msg.displayIndex === undefined && msg.displayId === undefined
            ? { ...msg, displayIndex: activeHostDisplayIndexRef.current }
            : msg
        const res = await window.easyRemoteNative.injectInput(cmdWithDisplay)
        if (
          res &&
          res.trusted === false &&
          (msg.type === 'mouse_down' || msg.type === 'key_event' || msg.type === 'shortcut')
        ) {
          const now = Date.now()
          if (peerClientId && now - lastUntrustedNotifyRef.current > 4000) {
            lastUntrustedNotifyRef.current = now
            client.send({
              type: 'channel:event',
              toClientId: peerClientId,
              payload: { type: 'control:untrusted' },
            })
          }
        }
      }
    }

    handleIncomingControlRef.current = handleIncomingControl

    hostRtc.onControlMessage = (msg) => {
      handleIncomingControl(msg, activeHostPeerIdRef.current || undefined)
    }
    hostControlHandlerRef.current = handleIncomingControl
    hostRtc.onHostPeerDisconnected = (sid) => {
      const closed = teardownHostSession('host_ice_disconnected', { expectedSessionId: sid })
      if (closed) {
        pushToast('info', '主控端连接已超时断开，已自动恢复本机状态')
      }
    }
    hostRtc.onChannelRpc = (reqId, channelName, action, payload) => {
      executeHostRpc(
        action,
        payload,
        activeHostPeerIdRef.current || '',
        (ok, dataOrErr) => {
          hostRtc.replyChannelRpc(channelName, reqId, ok, dataOrErr)
        },
        hostChannelVia()
      )
    }
    hostRtc.onLocalKeyframeRequest = () => {
      window.easyRemoteNative?.requestNativeKeyframe?.('main-remote').catch(() => {})
    }
    hostRtc.onMicAudioPacket = ({ base64, sampleRate }) => {
      if (!hostMicPlayerRef.current) {
        hostMicPlayerRef.current = new NativeAudioPlayer()
      }
      hostMicPlayerRef.current.setConfig(true, 90)
      hostMicPlayerRef.current.feedPcmInt16Base64(base64, sampleRate || 16000, 1)
    }

    const unsubPrivacy = window.easyRemoteNative?.onPrivacyDismissed?.(() => {
      hostSessionPolicyRef.current.privacyActive = false
      const controllerId = activeHostPeerIdRef.current
      if (controllerId) {
        client.send({
          type: 'channel:event',
          toClientId: controllerId,
          payload: {
            type: 'privacy:dismissed',
            sessionId: activeHostSessionIdRef.current,
            reason: 'local_hotkey',
          },
        })
      }
      pushToast('info', '本地通过快捷键退出了隐私防偷窥遮罩')
    })

    const unsubAuthRejected = client.onAuthRejected((rejection) => setSignalingAuthRejected(rejection))
    const unsubStatus = client.onStatusChange((connected, rttMs, ips) => {
      const wasConnected = signalingConnectedRef.current
      signalingConnectedRef.current = connected
      signalingRttMsRef.current = rttMs
      if (wasConnected !== connected) {
        setSignalingConnected(connected)
      }
      setLanIps((prev) =>
        prev.length === ips.length && prev.every((v, i) => v === ips[i]) ? prev : ips
      )
      if (!connected) {
        lastDisplayedRttRef.current = 0
        lastRttUiUpdateAtRef.current = 0
        setSignalingRttMs(0)
        setRttHistory((prev) => (prev.length === 0 ? prev : []))
        for (const slot of sessionPoolRef.current.list()) {
          if (slot.runtime.signalClient !== client) continue
          const isHealthyP2P =
            slot.runtime.rtc.isConnected() && slot.runtime.rtc.getTransportPath() !== 'relay-tcp'
          if (slot.session.remoteClientId && !isHealthyP2P) {
            slot.runtime.reconnectOverlay = {
              active: true,
              attempt: 1,
              maxAttempts: 5,
              message: '信令连接暂时中断，正在自动重连并恢复画面...',
            }
            if (slot.sessionId === sessionPoolRef.current.activeSessionId) {
              setReconnectOverlay(slot.runtime.reconnectOverlay)
            }
          }
        }
        return
      }
      if (!wasConnected) {
        void hostRtc.prefetchIceCredentials().catch(() => {})
        for (const slot of sessionPoolRef.current.list()) {
          if (slot.runtime.signalClient !== client) continue
          void slot.runtime.rtc.prefetchIceCredentials().catch(() => {})
          const isHealthyP2P =
            slot.runtime.rtc.isConnected() && slot.runtime.rtc.getTransportPath() !== 'relay-tcp'
          if (slot.session.remoteClientId && !isHealthyP2P) {
            slot.runtime.pendingSession = {
              sessionId: slot.sessionId,
              remoteClientId: slot.session.remoteClientId,
            }
            if (slot.sessionId === sessionPoolRef.current.activeSessionId) {
              pendingControllerSessionRef.current = slot.runtime.pendingSession
            }
            client.send({
              type: 'session:resume',
              sessionId: slot.sessionId,
              toClientId: slot.session.remoteClientId,
            })
          }
        }
      }
      if (appLowPowerRef.current || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
        return
      }
      const now = Date.now()
      const rttDelta = Math.abs(lastDisplayedRttRef.current - rttMs)
      const elapsed = now - lastRttUiUpdateAtRef.current
      if (lastRttUiUpdateAtRef.current === 0 || rttDelta >= 4 || elapsed >= 15_000) {
        lastDisplayedRttRef.current = rttMs
        lastRttUiUpdateAtRef.current = now
        setSignalingRttMs(rttMs)
        if (rttMs > 0) {
          setRttHistory((prev) => [...prev.slice(-19), rttMs])
        }
      }
    })

    // Forward local Electron PTY stdout & exit to remote controller via P2P TEXT_DATA_CHANNEL first
    const unsubTerm = window.easyRemoteNative?.onTermOutput(({ termId, data }) => {
      const ownerClientId = termOwnerMapRef.current.get(termId)
      if (ownerClientId) {
        const curRtc = activeHostRtcRef.current || hostRtc
        const curClient = activeHostSignalClientRef.current || client
        const sentDirect =
          ownerClientId === activeHostPeerIdRef.current &&
          curRtc.sendChannelDirect(STREAMER_CHANNELS.TEXT, { type: 'term:output', termId, data })
        if (!sentDirect) {
          curClient.send({
            type: 'channel:event',
            toClientId: ownerClientId,
            payload: { type: 'term:output', termId, data },
          })
        }
      }
    })
    const unsubTermExit = window.easyRemoteNative?.onTermExit(({ termId, code }) => {
      const ownerClientId = termOwnerMapRef.current.get(termId)
      termOwnerMapRef.current.delete(termId)
      if (ownerClientId) {
        const curRtc = activeHostRtcRef.current || hostRtc
        const curClient = activeHostSignalClientRef.current || client
        const sentDirect =
          ownerClientId === activeHostPeerIdRef.current &&
          curRtc.sendChannelDirect(STREAMER_CHANNELS.TEXT, { type: 'term:exit', termId, code })
        if (!sentDirect) {
          curClient.send({
            type: 'channel:event',
            toClientId: ownerClientId,
            payload: { type: 'term:exit', termId, code },
          })
        }
      }
    })

    // Forward local Chrome screencast frames & nav state to remote controller
    const unsubChromeFrame = window.easyRemoteNative?.onChromeFrame((frame) => {
      const ownerClientId = chromeOwnerClientIdRef.current
      if (!ownerClientId) return
      const payload = { type: 'chrome:frame', ...frame }
      const curRtc = activeHostRtcRef.current || hostRtc
      const curClient = activeHostSignalClientRef.current || client
      const sentDirect =
        ownerClientId === activeHostPeerIdRef.current &&
        curRtc.sendChannelDirect(STREAMER_CHANNELS.BINARY, payload)
      if (!sentDirect) {
        curClient.send({
          type: 'channel:event',
          toClientId: ownerClientId,
          payload,
        })
      }
    })
    const unsubChromeState = window.easyRemoteNative?.onChromeState((state) => {
      const ownerClientId = chromeOwnerClientIdRef.current
      if (ownerClientId) {
        ;(activeHostSignalClientRef.current || client).send({
          type: 'channel:event',
          toClientId: ownerClientId,
          payload: { type: 'chrome:state', ...state },
        })
      }
    })
    const unsubChromeStopped = window.easyRemoteNative?.onChromeStopped((info) => {
      const ownerClientId = chromeOwnerClientIdRef.current
      chromeOwnerClientIdRef.current = null
      if (ownerClientId) {
        ;(activeHostSignalClientRef.current || client).send({
          type: 'channel:event',
          toClientId: ownerClientId,
          payload: { type: 'chrome:stopped', ...info },
        })
      }
    })

    // Forward local plugin session frames, terminal output, state & stop notices to remote controller
    const unsubPluginFrame = window.easyRemoteNative?.onPluginSessionFrame?.((frame) => {
      const sid = String(frame?.sessionId || '')
      const ownerClientId = pluginSessionOwnerMapRef.current.get(sid)
      if (!ownerClientId) return
      const payload = { type: 'plugin:frame', ...frame }
      const curRtc = activeHostRtcRef.current || hostRtc
      const curClient = pluginSessionSignalMapRef.current.get(sid) || activeHostSignalClientRef.current || client
      const sentDirect =
        ownerClientId === activeHostPeerIdRef.current &&
        curRtc.sendChannelDirect(STREAMER_CHANNELS.BINARY, payload)
      if (!sentDirect) {
        curClient.send({
          type: 'channel:event',
          toClientId: ownerClientId,
          payload,
        })
      }
    })
    const unsubPluginTerm = window.easyRemoteNative?.onPluginSessionTerminal?.((termEv) => {
      const sid = String(termEv?.sessionId || '')
      const ownerClientId = pluginSessionOwnerMapRef.current.get(sid)
      if (!ownerClientId) return
      const payload = { type: 'plugin:terminal', ...termEv }
      const curRtc = activeHostRtcRef.current || hostRtc
      const curClient = pluginSessionSignalMapRef.current.get(sid) || activeHostSignalClientRef.current || client
      const sentDirect =
        ownerClientId === activeHostPeerIdRef.current &&
        curRtc.sendChannelDirect(STREAMER_CHANNELS.TEXT, payload)
      if (!sentDirect) {
        curClient.send({
          type: 'channel:event',
          toClientId: ownerClientId,
          payload,
        })
      }
    })
    const unsubPluginState = window.easyRemoteNative?.onPluginSessionState?.((stateEv) => {
      const sid = String(stateEv?.sessionId || '')
      const ownerClientId = pluginSessionOwnerMapRef.current.get(sid)
      if (!ownerClientId) return
      const curClient = pluginSessionSignalMapRef.current.get(sid) || activeHostSignalClientRef.current || client
      curClient.send({
        type: 'channel:event',
        toClientId: ownerClientId,
        payload: { type: 'plugin:state', ...stateEv },
      })
    })
    const unsubPluginStopped = window.easyRemoteNative?.onPluginSessionStopped?.((info) => {
      const sid = String(info?.sessionId || '')
      const ownerClientId = pluginSessionOwnerMapRef.current.get(sid)
      const curClient = pluginSessionSignalMapRef.current.get(sid) || activeHostSignalClientRef.current || client
      if (sid) {
        pluginSessionOwnerMapRef.current.delete(sid)
        pluginSessionSignalMapRef.current.delete(sid)
      }
      if (ownerClientId) {
        curClient.send({
          type: 'channel:event',
          toClientId: ownerClientId,
          payload: { type: 'plugin:stopped', ...info },
        })
      }
    })

    // Host side: forward remote TCP socket chunks back to controller
    const unsubRemotePortData = window.easyRemoteNative?.onRemotePortData(({ connId, base64 }) => {
      const owner = portOwnerMapRef.current.get(connId)
      if (owner) {
        client.send({
          type: 'channel:event',
          toClientId: owner,
          payload: { type: 'port:data', connId, base64 },
        })
      }
    })
    const unsubRemotePortClosed = window.easyRemoteNative?.onRemotePortClosed(({ connId }) => {
      const owner = portOwnerMapRef.current.get(connId)
      portOwnerMapRef.current.delete(connId)
      if (owner) {
        client.send({
          type: 'channel:event',
          toClientId: owner,
          payload: { type: 'port:closed', connId },
        })
      }
    })

    // Controller side: bridge local listening sockets (e.g. 127.0.0.1:9222 CDP tunnel) -> host
    const unsubLocalPortConnect = window.easyRemoteNative?.onLocalPortConnect(({ ruleId, connId }) => {
      const rule = localTunnelRulesRef.current.get(ruleId)
      if (!rule) {
        window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
        return
      }
      if (isSelfLoopPortTarget(rule.remoteHost, rule.remotePort, settingsRef.current.signalingUrl)) {
        updateRuleTunnelState(ruleId, {
          lastErrorCode: 'PORT_SELF_LOOP',
          lastError: '禁止映射 EasyRemote 信令或发现自身端口（自环保护）',
        })
        pushToast('warning', '已拦截端口自环：禁止映射信令/发现端口 (9446/9447)')
        window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
        return
      }
      const tunnelId = `t_${connId.replace(/[^a-zA-Z0-9_-]/g, '')}`
      const connState = {
        ruleId,
        targetClientId: rule.targetClientId,
        ready: false,
        queue: [] as string[],
      }
      localTunnelConnsRef.current.set(connId, connState)
      // Y1 L3: with a bound session to that device the tunnel is encrypted end to end under the session key; a host
      // that cannot do that refuses, and we never fall back to plaintext or the JSON path for it.
      const boundSlot = sessionPoolRef.current
        .list()
        .find(
          (s) =>
            s.session.remoteClientId === rule.targetClientId && (s.session.identityLevel || 'unverified') !== 'unverified'
        )
      const e2eSessionId = boundSlot?.sessionId || ''
      client
        .requestRpc(rule.targetClientId, 'port:open', {
          connId,
          host: rule.remoteHost || '127.0.0.1',
          port: rule.remotePort,
          tunnelId,
          binary: Boolean(window.easyRemoteNative?.portAttachBinary),
          ...(e2eSessionId ? { e2eSessionId } : {}),
        })
        .then(async (res: any) => {
          const cur = localTunnelConnsRef.current.get(connId)
          if (!cur) return
          if (!res?.ok) {
            localTunnelConnsRef.current.delete(connId)
            const errCode = String(res?.code || 'PORT_ERROR')
            const errMsg = String(res?.error || '连接远端端口失败')
            updateRuleTunnelState(ruleId, {
              lastErrorCode: errCode,
              lastError: errMsg,
            })
            if (errCode === 'PORT_REFUSED') {
              pushToast('warning', `远端端口 ${rule.remotePort} 未监听 (ECONNREFUSED)`)
            } else if (errCode === 'PORT_SELF_LOOP') {
              pushToast('warning', errMsg)
            } else {
              pushToast('error', `端口映射连接失败：${errMsg}`)
            }
            window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
            return
          }
          if (e2eSessionId && (res.mode !== 'binary' || Number(res.e2e) !== 1)) {
            localTunnelConnsRef.current.delete(connId)
            updateRuleTunnelState(ruleId, { lastErrorCode: 'E2E_REQUIRED', lastError: '对端未建立加密端口隧道，已拒绝明文传输' })
            client.requestRpc(rule.targetClientId, 'port:close', { connId }).catch(() => {})
            window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
            return
          }
          if (res.mode === 'binary' && window.easyRemoteNative?.portAttachBinary) {
            try {
              const ctrlWsUrl = buildTunnelWsUrl(settingsRef.current.signalingUrl, tunnelId, 'controller')
              const attached = await window.easyRemoteNative.portAttachBinary(
                ruleId,
                connId,
                ctrlWsUrl,
                e2eSessionId ? { e2eSessionId, tunnelId, peerClientId: rule.targetClientId } : undefined
              )
              if (attached?.ok) {
                localTunnelConnsRef.current.delete(connId)
                updateRuleTunnelState(ruleId, {
                  transportMode: 'binary',
                  lastErrorCode: undefined,
                  lastError: undefined,
                })
                return
              }
            } catch {
              // fall through to close on binary attach failure
            }
            localTunnelConnsRef.current.delete(connId)
            updateRuleTunnelState(ruleId, {
              lastErrorCode: 'BINARY_TUNNEL_FAILED',
              lastError: '二进制隧道 WebSocket 握手失败',
            })
            window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
            return
          }
          await window.easyRemoteNative?.portResumeLegacy?.(ruleId, connId).catch(() => {})
          updateRuleTunnelState(ruleId, {
            transportMode: 'json',
            lastErrorCode: undefined,
            lastError: undefined,
          })
          cur.ready = true
          while (cur.queue.length > 0) {
            const b64 = cur.queue.shift()!
            recordRuleBytes(cur.ruleId, Math.floor(b64.length * 0.75))
            client.requestRpc(cur.targetClientId, 'port:data', { connId, base64: b64 }).catch(() => {})
          }
        })
        .catch((err: any) => {
          localTunnelConnsRef.current.delete(connId)
          updateRuleTunnelState(ruleId, {
            lastErrorCode: 'PORT_ERROR',
            lastError: err?.message || '端口隧道握手超时',
          })
          window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
        })
    })
    const unsubLocalPortStats = window.easyRemoteNative?.onLocalPortStats?.(({ ruleId, bytes }) => {
      recordRuleBytes(ruleId, bytes)
    })
    const unsubLocalPortData = window.easyRemoteNative?.onLocalPortData(({ connId, base64 }) => {
      const conn = localTunnelConnsRef.current.get(connId)
      if (!conn) return
      if (!conn.ready) {
        conn.queue.push(base64)
      } else {
        recordRuleBytes(conn.ruleId, Math.floor(base64.length * 0.75))
        client.requestRpc(conn.targetClientId, 'port:data', { connId, base64 }).catch(() => {})
      }
    })
    const unsubLocalPortClosed = window.easyRemoteNative?.onLocalPortClosed(({ connId }) => {
      const conn = localTunnelConnsRef.current.get(connId)
      if (conn) {
        localTunnelConnsRef.current.delete(connId)
        client.requestRpc(conn.targetClientId, 'port:close', { connId }).catch(() => {})
      }
    })

    const buildHostIdentityPayload = (trustedByHost = false) => {
      const id = deviceIdentityRef.current
      if (!id?.publicKeyHex) return undefined
      const localDev = devicesRef.current.find((d) => d.isLocal) ?? devicesRef.current[0]
      const ws = workspaceCaRef.current
      return {
        publicKeyHex: id.publicKeyHex,
        fingerprint: id.fingerprint || '',
        name: localDev?.name || 'Polaris Peer',
        os: localDev?.os || 'macos',
        workspaceId: ws?.configured ? ws.workspaceId || '' : '',
        directEndpoints: directEndpointsRef.current || [],
        trustedByHost,
      }
    }

    const handleControllerSignalingMsg = async (
      msg: Record<string, any>,
      sigClient: SignalingClient
    ): Promise<boolean> => {
      if (msg.type === 'session:peer_reconnecting') {
        const slot = msg.sessionId ? sessionPoolRef.current.get(msg.sessionId) : null
        if (slot && slot.runtime.signalClient === sigClient) {
          slot.runtime.connectionState = 'disconnected'
          slot.runtime.reconnectOverlay = {
            active: true,
            attempt: 1,
            maxAttempts: 5,
            message: msg.message || '对端网络波动，正在尝试 12 秒内无感重连...',
          }
          if (sessionPoolRef.current.activeSessionId === slot.sessionId) {
            setConnectionState('disconnected')
            setReconnectOverlay(slot.runtime.reconnectOverlay)
            transitionSessionFsm(REMOTE_SESSION_STATES.RECONNECTING, { reason: 'peer_reconnecting' })
          }
          return true
        }
        return false
      }

      if (msg.type === 'session:accept') {
        const slot = msg.sessionId ? sessionPoolRef.current.get(msg.sessionId) : null
        const pending = slot?.runtime.pendingSession
        if (!slot || !pending || pending.sessionId !== msg.sessionId) {
          return false
        }
        // D2a: the host decides the permission. A host that granted only view turns this session view-only here too.
        if (msg.grantedMode === 'view' && slot.session.mode !== 'view') {
          updateControllerSlotSession(slot.sessionId, { mode: 'view' })
          pushToast('info', '对方只授予了观看权限，本次会话为只读观看')
        }
        // Y1 L1 (networking.md D7): check the host's signed half of the handshake before anything in this accept is
        // used. A resumed accept keeps the key bound when the session started.
        let boundHostPub = ''
        if (!msg.resumed && window.easyRemoteNative?.e2eControllerFinish) {
          const targetDevice = devicesRef.current.find((d) => d.id === slot.session.deviceId)
          const fin = await window.easyRemoteNative
            .e2eControllerFinish({
              sessionId: msg.sessionId,
              hostAuth: msg.hostAuth || null,
              expectedHostPub: targetDevice?.publicKeyHex || '',
              requireBinding: Boolean(settingsRef.current.requireE2eBinding),
            })
            .catch((): E2eResult & { hostPub?: string } => ({ ok: false, reason: 'e2e-error' }))
          if (!fin.ok) {
            teardownControllerSlot(slot.sessionId, {
              sendRemoteClose: true,
              reason: 'e2e_mismatch',
              toastMessage: e2eFailureMessage(fin.reason),
              toastType: 'error',
            })
            return true
          }
          if (slot.runtime.disposed || !sessionPoolRef.current.get(msg.sessionId)) return true
          if (fin.level && fin.level !== 'unverified') {
            const sealed = await registerSignalSeal(String(msg.fromClientId || slot.session.remoteClientId || ''), msg.sessionId, 'controller')
            if (!sealed) {
              teardownControllerSlot(slot.sessionId, {
                sendRemoteClose: true,
                reason: 'e2e_mismatch',
                toastMessage: e2eFailureMessage('e2e-error'),
                toastType: 'error',
              })
              return true
            }
          }
          boundHostPub = String(fin.hostPub || '')
          updateControllerSlotSession(slot.sessionId, {
            identityLevel: fin.level || 'unverified',
            e2eVerificationCode: fin.level === 'session' ? fin.verificationCode : undefined,
          })
          if (fin.legacy) pushToast('warning', '对方版本较旧，无法验证身份；本次会话不能发送 NAS 密码等敏感信息')
        }
        // Reciprocal bidirectional trust & direct endpoint cache from host's session:accept
        const hi = msg.hostIdentity
        if (hi?.publicKeyHex && window.easyRemoteNative) {
          const mergedEps = [
            ...(Array.isArray(hi.directEndpoints) ? hi.directEndpoints : []),
            ...(slot.runtime.directWsUrl
              ? [{ kind: 'lan', host: '', port: 9446, wsUrl: slot.runtime.directWsUrl }]
              : []),
          ].filter((ep: any) => ep && ep.wsUrl)
          if (mergedEps.length > 0 && window.easyRemoteNative.peerRecordEndpoints) {
            window.easyRemoteNative
              .peerRecordEndpoints({
                publicKeyHex: String(hi.publicKeyHex),
                fingerprint: String(hi.fingerprint || ''),
                workspaceId: String(hi.workspaceId || ''),
                name: String(hi.name || slot.session.deviceName || 'Polaris Peer'),
                os: String(hi.os || slot.session.deviceOs || 'macos'),
                clientId: String(msg.fromClientId || ''),
                source: 'session-accept',
                endpoints: mergedEps,
              })
              .then((saved) => {
                if (saved?.ok && Array.isArray(saved.records)) setKnownPeerEndpoints(saved.records)
              })
              .catch(() => {})
          }
          // Y1: only a key this device just bound through the host's signature, so the hub cannot plant a trusted key.
          if (hi.trustedByHost && boundHostPub && boundHostPub === String(hi.publicKeyHex).toLowerCase() && window.easyRemoteNative.peerTrust) {
            window.easyRemoteNative
              .peerTrust({
                publicKeyHex: String(hi.publicKeyHex),
                name: String(hi.name || slot.session.deviceName || 'Polaris Peer'),
                os: String(hi.os || slot.session.deviceOs || 'macos'),
              })
              .then((trRes) => {
                if (trRes?.ok && Array.isArray(trRes.peers)) {
                  setTrustedPeers(trRes.peers)
                  pushToast('success', `已与「${hi.name || slot.session.deviceName}」完成双向永久信任`)
                }
              })
              .catch(() => {})
          }
        }

        slot.runtime.pendingSession = null
        slot.runtime.connectStage = 'ice_stun'
        if (sessionPoolRef.current.activeSessionId === msg.sessionId) {
          pendingControllerSessionRef.current = null
          setConnectStage('ice_stun')
          transitionSessionFsm(REMOTE_SESSION_STATES.HANDSHAKING, { sessionId: msg.sessionId })
        }
        try {
          if (slot.runtime.disposed || !sessionPoolRef.current.get(msg.sessionId)) return true
          await slot.runtime.rtc.startAsController(msg.sessionId, msg.fromClientId, {
            highSpeedTransit: Boolean(slot.session.highSpeedTransit),
            localAbilityMap: localAbilityMapRef.current || undefined,
          })

          const curSet = settingsRef.current
          const slotAfter = sessionPoolRef.current.get(msg.sessionId)
          const sessNow = slotAfter?.session
          if (!slotAfter || slotAfter.runtime.disposed || !sessNow || sessNow.sessionId !== msg.sessionId) {
            return true
          }

          let mobileVirtualSize: { width: number; height: number } | null = null
          if (
            detectMobileController() &&
            sessNow.deviceOs === 'macos' &&
            sessNow.autoRotateMobileDisplay !== false &&
            !msg.resumed
          ) {
            const dpr = Math.max(1, Number(window.devicePixelRatio || 1))
            const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
            const spec = computeMobileControllerDisplaySpec({
              cssWidth: Number(window.visualViewport?.width || window.innerWidth || 390),
              cssHeight: Number(window.visualViewport?.height || window.innerHeight || 844),
              dpr,
              hiDPI: true,
              coarsePointer: coarse,
            })
            const vd = await sigClient
              .requestRpc<{ ok?: boolean; displayId?: number; pixelWidth?: number; pixelHeight?: number }>(
                msg.fromClientId,
                'system:create_virtual_display',
                {
                  width: spec.logicalWidth,
                  height: spec.logicalHeight,
                  refreshRate: sessNow.fps || 60,
                  hiDPI: spec.hiDPI,
                  // The phone-shaped display becomes the host's desktop (physical displays mirror it), so the stream
                  // fills the phone without black bars.
                  mirrorHost: true,
                }
              )
              .catch(() => null)
            if (vd?.ok && vd.displayId) {
              const sCheck = sessionPoolRef.current.get(msg.sessionId)
              if (!sCheck || sCheck.runtime.disposed) {
                void sigClient
                  .requestRpc(msg.fromClientId, 'system:remove_virtual_display', { displayId: vd.displayId })
                  .catch(() => {})
                return true
              }
              slotAfter.runtime.virtualDisplayId = vd.displayId
              if (sessionPoolRef.current.activeSessionId === msg.sessionId) {
                activeVirtualDisplayIdRef.current = vd.displayId
              }
              mobileVirtualSize = {
                width: Number(vd.pixelWidth || spec.pixelWidth),
                height: Number(vd.pixelHeight || spec.pixelHeight),
              }
              updateControllerSlotSession(msg.sessionId, {
                customResolution: `${spec.logicalWidth}×${spec.logicalHeight}`,
              })
            }
          } else if (
            curSet.autoVirtualDisplay &&
            !slotAfter.runtime.virtualDisplayId
          ) {
            sigClient
              .requestRpc<{ ok?: boolean; displayId?: number }>(
                msg.fromClientId,
                'system:create_virtual_display',
                {
                  width: window.screen?.width || 1920,
                  height: window.screen?.height || 1080,
                  refreshRate: 60,
                  hiDPI: false,
                }
              )
              .then((vd) => {
                if (vd?.ok && vd.displayId) {
                  const s = sessionPoolRef.current.get(msg.sessionId)
                  if (!s || s.runtime.disposed) {
                    void sigClient
                      .requestRpc(msg.fromClientId, 'system:remove_virtual_display', { displayId: vd.displayId })
                      .catch(() => {})
                    return
                  }
                  s.runtime.virtualDisplayId = vd.displayId
                  if (sessionPoolRef.current.activeSessionId === msg.sessionId) {
                    activeVirtualDisplayIdRef.current = vd.displayId
                  }
                  pushToast('info', '已自动为本次远控创建匹配分辨率虚拟屏')
                }
              })
              .catch(() => {})
          }

          sigClient.send({
            type: 'channel:event',
            toClientId: msg.fromClientId,
            payload: {
              type: 'SimpleAction.setAutoLock',
              enabled: Boolean(sessNow.autoLockOnDisconnect),
            },
          })

          if (curSet.defaultPrivacyMode && curSet.defaultPrivacyMode !== 'off') {
            sigClient
              .requestRpc(msg.fromClientId, 'system:privacy_screen', {
                mode: curSet.defaultPrivacyMode,
                screensaverPreset: sessNow.screensaverPreset,
                customWallpaper: curSet.customPrivacyWallpaper || '',
              })
              .catch(() => {})
            if (sessNow.remoteMute) {
              sigClient.requestRpc(msg.fromClientId, 'system:mute', { muted: true }).catch(() => {})
            }
            pushToast('info', '已按安全设置自动启用被控端防窥遮罩')
          }

          const supportedNativeCodec =
            curSet.preferNativeEngine && sessNow.deviceOs === 'macos'
              ? await detectPreferredNativeCodec()
              : null
          const slotBeforeMedia = sessionPoolRef.current.get(msg.sessionId)
          if (!slotBeforeMedia || slotBeforeMedia.runtime.disposed) return true
          if (supportedNativeCodec) {
            const codecChoice: 'h264' | 'hevc' =
              sessNow.nativeCodec === 'hevc' && supportedNativeCodec === 'hevc'
                ? 'hevc'
                : supportedNativeCodec
            const followHost = !mobileVirtualSize && (sessNow.resolutionMode ?? 'controlled') === 'controlled'
            const phys = mobileVirtualSize || getPhysicalCaptureSize(3840, 2160)
            const defaultMbps =
              sessNow.customBitrateMbps ||
              (sessNow.quality === 'original' ? 50 : sessNow.quality === 'speed' ? 4 : 16)
            const direct = openDirectMediaTransport(msg.sessionId, sessNow.highSpeedTransit)
            sigClient
              .requestRpc<{ ok?: boolean }>(msg.fromClientId, 'system:start_native_media', {
                codec: codecChoice,
                fps: sessNow.fps || 60,
                followHost,
                width: followHost ? undefined : phys.width,
                height: followHost ? undefined : phys.height,
                bitrate: Math.round(defaultMbps * 1_000_000),
                colorMode: sessNow.colorMode || 'normal',
                hdr: Boolean(sessNow.hdrEnabled),
                showsCursor: shouldCaptureHostCursor(sessNow),
                directMediaWsUrl: direct?.hostWsUrl,
                ...(direct?.encrypted ? { e2eTunnelId: direct.mediaTunnelId } : {}),
              })
              .then((nm) => {
                const slotNow = sessionPoolRef.current.get(msg.sessionId)
                if (!slotNow || slotNow.runtime.disposed) {
                  closeDirectMediaTransport(msg.sessionId)
                  return
                }
                if (nm?.ok) {
                  updateControllerSlotSession(msg.sessionId, {
                    nativeEngineEnabled: true,
                    nativeCodec: codecChoice,
                    nativeDirectMedia: Boolean(direct?.hostWsUrl),
                    ...(direct?.hostWsUrl ? { tunnelEncrypted: direct.encrypted } : {}),
                    ...(direct?.hostWsUrl ? { transportPath: 'native-hw' } : {}),
                  })
                  for (const delayMs of [450, 1600]) {
                    const kickTimer = window.setTimeout(() => {
                      const s = sessionPoolRef.current.get(msg.sessionId)
                      if (!s || s.runtime.disposed || s.runtime.hasFirstFrame) return
                      s.runtime.rtc.sendControl({ type: 'request_keyframe' })
                    }, delayMs)
                    slotNow.runtime.keyframeKickTimers.push(kickTimer)
                  }
                } else {
                  closeDirectMediaTransport(msg.sessionId)
                }
              })
              .catch(() => {
                closeDirectMediaTransport(msg.sessionId)
              })
          }

          const targetAppName =
            sessNow?.launchAppName ||
            (sessNow?.launchAppId
              ? staticDevices.find((d) => d.id === sessNow.deviceId)?.quickApps.find((a) => a.id === sessNow.launchAppId)
                  ?.name
              : '')
          if (targetAppName) {
            sigClient
              .requestRpc<{ ok?: boolean; error?: string }>(msg.fromClientId, 'system:launch_app', {
                appName: targetAppName,
              })
              .then((res) => {
                if (res && !res.ok) {
                  pushToast('warning', `远端启动「${targetAppName}」失败：${res.error || '未找到应用'}`)
                }
              })
              .catch(() => {
                pushToast('warning', `远端启动「${targetAppName}」失败`)
              })
          }
        } catch (err: any) {
          pushToast('error', `流媒体启动失败：${err?.message || '未知错误'}`)
        }
        return true
      }

      if (msg.type === 'session:takeover') {
        const targetSlot = msg.sessionId
          ? sessionPoolRef.current.get(msg.sessionId)
          : msg.fromClientId
            ? sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId) || null
            : null
        if (!targetSlot || targetSlot.runtime.signalClient !== sigClient) return false
        teardownControllerSlot(targetSlot.sessionId, {
          reason: 'takeover',
          kickedOut: true,
          toastMessage: msg.message || '当前远控会话已被其他端接管',
          toastType: 'warning',
        })
        return true
      }

      if (msg.type === 'negotiate:info') {
        const remoteAbilities = msg.abilityMap?.abilities || {}
        const localAbilities = localAbilityMapRef.current?.abilities || {}
        const negotiated = {
          privacyScreen: Boolean(remoteAbilities.ff_system_metrics_private_screen),
          autoLock: Boolean(remoteAbilities.ff_system_metrics_auto_lock),
          resumableFileTransfer: Boolean(remoteAbilities.ff_file_transfer_ftp2_resumable),
          virtualDisplay: Boolean(remoteAbilities.ff_capture_setting_auto_create_virtual_display),
          clipboardSync: Boolean(localAbilities.remote_clipboard_v5 || remoteAbilities.remote_clipboard_v5),
          tmuxTerminal: Boolean(remoteAbilities.ct_terminal_tmux),
          portMapping: Boolean(remoteAbilities.ct_portmapping),
          h265Codec: Boolean(remoteAbilities.codec_h265),
          relayTransport: true,
        }
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          (msg.fromClientId &&
            sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)) ||
          null
        if (targetSlot && targetSlot.runtime.signalClient === sigClient) {
          targetSlot.runtime.rtc.setNegotiatedAbilities(negotiated)
          updateControllerSlotSession(targetSlot.sessionId, { negotiatedAbilities: negotiated })
          return true
        }
        return false
      }

      if (msg.type === 'relay:frame') {
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          (msg.fromClientId &&
            sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)) ||
          null
        if (targetSlot && targetSlot.runtime.signalClient === sigClient) {
          targetSlot.runtime.rtc.handleIncomingRelayFrame({
            dataUrl: msg.dataUrl,
            width: msg.width,
            height: msg.height,
            ts: msg.ts,
            seq: msg.seq,
          })
          return true
        }
        return false
      }

      if (msg.type === 'relay:media_packet') {
        const pkt: MediaPacketPayload = {
          packetType: msg.packetType,
          codecId: msg.codecId,
          timestampMs: msg.timestampMs,
          base64: msg.base64 || '',
        }
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          (msg.fromClientId &&
            sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)) ||
          null
        if (targetSlot && targetSlot.runtime.signalClient === sigClient) {
          deliverNativePacket(pkt, 'signaling', targetSlot.sessionId)
          return true
        }
        return false
      }

      if (msg.type === 'session:reject' || msg.type === 'session:error') {
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          (msg.fromClientId &&
            sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)) ||
          null
        if (targetSlot && targetSlot.runtime.signalClient === sigClient) {
          teardownControllerSlot(targetSlot.sessionId, {
            reason: msg.type,
            toastMessage: msg.message || '对方拒绝了远程连接',
            toastType: 'error',
          })
          return true
        }
        if (sigClient === signalingRef.current) {
          closeSessionFsm(msg.type)
          pendingControllerSessionRef.current = null
          setReconnectOverlay(null)
          pushToast('error', msg.message || '对方拒绝了远程连接')
          return true
        }
        return false
      }

      if (msg.type === 'webrtc:answer') {
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient) ||
          null
        if (targetSlot && targetSlot.runtime.signalClient === sigClient) {
          await targetSlot.runtime.rtc.handleAnswer(msg.sdp, msg.sessionId, msg.bind)
          return true
        }
        return false
      }

      if (msg.type === 'webrtc:ice') {
        const isForHost =
          sigClient === activeHostSignalClientRef.current &&
          Boolean(
            (msg.sessionId && msg.sessionId === activeHostSessionIdRef.current) ||
              (!msg.sessionId && msg.fromClientId && msg.fromClientId === activeHostPeerIdRef.current)
          )
        if (!isForHost) {
          const targetSlot =
            (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
            sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId) ||
            null
          if (targetSlot && targetSlot.runtime.signalClient === sigClient) {
            await targetSlot.runtime.rtc.handleIceCandidate(msg.candidate, msg.sessionId)
            return true
          }
        }
        return false
      }

      if (msg.type === 'session:close') {
        const ctrlSlot = msg.sessionId
          ? sessionPoolRef.current.get(msg.sessionId)
          : msg.fromClientId
            ? sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId) || null
            : null
        const isHostClose =
          sigClient === activeHostSignalClientRef.current &&
          Boolean(
            activeHostSessionIdRef.current &&
              (!msg.sessionId || msg.sessionId === activeHostSessionIdRef.current)
          )
        if (ctrlSlot && ctrlSlot.runtime.signalClient === sigClient && !isHostClose) {
          const closeReason = msg.reason === 'peer_disconnect' ? 'peer_disconnect' : 'remote_close'
          teardownControllerSlot(ctrlSlot.sessionId, {
            reason: closeReason,
            toastMessage: msg.message || '对端已结束远程会话',
            toastType: msg.reason === 'peer_disconnect' ? 'warning' : 'info',
          })
          return true
        }
        return false
      }

      if (msg.type === 'channel:event' && msg.payload && sigClient !== signalingRef.current) {
        // Handle controller-side events coming back over PeerTransportPool connections
        const isPluginEvent = String(msg.payload.type || '').startsWith('plugin:')
        const isActivePluginOwner = Boolean(
          msg.fromClientId && activePluginSessionRef.current?.clientId === msg.fromClientId
        )
        if (!isControllerRemotePeer(msg.fromClientId) && !(isPluginEvent && isActivePluginOwner)) {
          return false
        }
        if (msg.payload.type === 'term:output') {
          for (const fn of remoteTermListenersRef.current) fn({ termId: msg.payload.termId, data: msg.payload.data })
          return true
        }
        if (msg.payload.type === 'term:exit') {
          for (const fn of remoteTermExitListenersRef.current) fn({ termId: msg.payload.termId, code: Number(msg.payload.code ?? 0) })
          return true
        }
        if (msg.payload.type === 'chrome:frame') {
          for (const fn of remoteChromeFrameListenersRef.current) fn(msg.payload as any)
          return true
        }
        if (msg.payload.type === 'chrome:state') {
          for (const fn of remoteChromeStateListenersRef.current) fn(msg.payload as any)
          return true
        }
        if (msg.payload.type === 'chrome:stopped') {
          for (const fn of remoteChromeStoppedListenersRef.current) fn({ reason: msg.payload.reason, code: msg.payload.code })
          return true
        }
        if (msg.payload.type === 'plugin:frame') {
          for (const fn of remotePluginFrameListenersRef.current) fn(msg.payload as any)
          return true
        }
        if (msg.payload.type === 'plugin:terminal') {
          for (const fn of remotePluginTermListenersRef.current) fn(msg.payload as any)
          return true
        }
        if (msg.payload.type === 'plugin:state') {
          for (const fn of remotePluginStateListenersRef.current) fn(msg.payload as any)
          return true
        }
        if (msg.payload.type === 'plugin:stopped') {
          for (const fn of remotePluginStoppedListenersRef.current) fn(msg.payload as any)
          return true
        }
        if (msg.payload.type === 'control:untrusted') {
          const slot = sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)
          if (slot) slot.runtime.remoteControlUntrusted = true
          if (!slot || slot.sessionId === sessionPoolRef.current.activeSessionId) setRemoteControlUntrusted(true)
          return true
        }
        if (msg.payload.type === 'capture:untrusted') {
          const slot = sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)
          if (slot) slot.runtime.remoteCaptureUntrusted = true
          if (!slot || slot.sessionId === sessionPoolRef.current.activeSessionId) setRemoteCaptureUntrusted(true)
          return true
        }
        if (msg.payload.type === 'privacy:dismissed') {
          const targetSlot =
            (msg.payload.sessionId && sessionPoolRef.current.get(msg.payload.sessionId)) ||
            sessionPoolRef.current.list().find((s) => s.runtime.signalClient === sigClient && s.session.remoteClientId === msg.fromClientId)
          if (targetSlot) updateControllerSlotSession(targetSlot.sessionId, { privacyMode: 'off' })
          pushToast('warning', '被控端已通过本地快捷键退出隐私防偷窥模式')
          return true
        }
        handleIncomingControl(msg.payload, msg.fromClientId)
        return true
      }

      return false
    }
    controllerMsgHandlerRef.current = handleControllerSignalingMsg

    // Hub-originated wireless second-screen messages (from the main signaling or this device's own LAN hub).
    secondScreenHubHandlerRef.current = async (msg, replyClient) => {
      if (msg.type === 'second_screen:pair_request') {
        const pairId = String(msg.pairId || '')
        if (!pairId) return
        if (msg.cancelled) {
          setSecondScreen((prev) => ({
            ...prev,
            pairRequests: (prev.pairRequests || []).filter((r) => r.pairId !== pairId),
          }))
          return
        }
        const req = {
          pairId,
          pairCode: String(msg.pairCode || ''),
          receiverIp: String(msg.receiverIp || ''),
          deviceLabel: String(msg.deviceLabel || ''),
          expiresAt: Number(msg.expiresAt || Date.now() + 120_000),
          v: msg.v === 2 ? 2 : undefined,
          runtime: msg.runtime === 'tv' || msg.runtime === 'web' ? msg.runtime : undefined,
          fingerprint: msg.fingerprint ? String(msg.fingerprint) : undefined,
          keyProtection:
            msg.keyProtection === 'webcrypto' || msg.keyProtection === 'keystore' || msg.keyProtection === 'software'
              ? msg.keyProtection
              : undefined,
          legacy: msg.v === 2 ? false : true,
        } as SecondScreenPairRequest
        setSecondScreen((prev) => ({
          ...prev,
          pairRequests: [...(prev.pairRequests || []).filter((r) => r.pairId !== pairId), req],
        }))
        pushToast('info', `有设备请求接入无线副屏（${req.deviceLabel || req.receiverIp}，配对码 ${req.pairCode || '—'}），请核对配对码后确认`)
        return
      }

      if (msg.type === 'second_screen:client_joined' || msg.type === 'second_screen:resize') {
        const isJoin = msg.type === 'second_screen:client_joined'
        const scr = msg.screen && typeof msg.screen === 'object' ? msg.screen : null
        const incomingScale: SecondScreenScaleMode | undefined =
          scr?.scaleMode === 'large' || scr?.scaleMode === 'balanced' || scr?.scaleMode === 'compact'
            ? scr.scaleMode
            : undefined
        const ssCur = secondScreenRef.current
        // Only one receiver shapes the display. Hubs that do not tag the receiver keep the old "last report wins".
        const rid = msg.receiverId ? String(msg.receiverId) : ''
        if ((isJoin && !ssCur.displayAttached) || !ssPrimaryReceiverRef.current) {
          ssPrimaryReceiverRef.current = rid || 'default'
          ssPrimaryScaleRef.current = incomingScale || null
        }
        const isPrimary = !rid || ssPrimaryReceiverRef.current === rid
        // The host's scale step wins: receivers report theirs on every message, so only a change (the receiver's
        // scale button) counts as a request to switch.
        let explicitScale: SecondScreenScaleMode | undefined
        if (isPrimary && !isJoin && incomingScale) {
          if (ssPrimaryScaleRef.current && incomingScale !== ssPrimaryScaleRef.current) explicitScale = incomingScale
          ssPrimaryScaleRef.current = incomingScale
        }
        const receiverInfo: SecondScreenReceiverDevice | undefined = scr
          ? {
              label: String(scr.deviceLabel || '移动设备'),
              cssWidth: Number(scr.cssWidth || 0),
              cssHeight: Number(scr.cssHeight || 0),
              physWidth: Number(scr.physWidth || 0),
              physHeight: Number(scr.physHeight || 0),
              dpr: Number(scr.dpr || 1),
              orientation: scr.orientation === 'portrait' ? 'portrait' : 'landscape',
              scaleMode: incomingScale,
            }
          : undefined
        const joinedReceiver = msg.receiver && typeof msg.receiver === 'object' ? msg.receiver : null
        const receiverSecurity: SecondScreenReceiverSecurity | undefined = isJoin
          ? {
              encrypted: msg.encrypted === true,
              legacy: msg.encrypted !== true,
              runtime: joinedReceiver?.runtime === 'tv' || joinedReceiver?.runtime === 'web' ? joinedReceiver.runtime : undefined,
              keyProtection: joinedReceiver?.keyProtection || undefined,
              fingerprint: joinedReceiver?.fingerprint ? String(joinedReceiver.fingerprint) : undefined,
              name: joinedReceiver?.name ? String(joinedReceiver.name) : undefined,
            }
          : undefined
        if (explicitScale) secondScreenRef.current = { ...secondScreenRef.current, scaleMode: explicitScale }
        setSecondScreen((prev) => ({
          ...prev,
          clientConnected: true,
          ...(receiverSecurity ? { receiverSecurity } : {}),
          ...(receiverInfo && isPrimary ? { receiverDevice: receiverInfo } : {}),
          ...(explicitScale ? { scaleMode: explicitScale } : {}),
        }))
        if (ssCur.active && !ssCur.displayAttached) {
          // First receiver: only now create the virtual display, sized from its screen at the host's scale step.
          if (isJoin) {
            void attachSecondScreenDisplayRef.current?.(scr)
          } else if (scr && isPrimary) {
            secondScreenPendingScreenRef.current = scr
          }
        } else if (ssCur.active && scr && isPrimary && ssCur.resolutionMode !== 'manual') {
          // Reshape in place, at most once per ~1.5 s and only after reports settle (rotation sends several).
          ssLatestScreenRef.current = scr
          if (ssFitTimerRef.current !== null) window.clearTimeout(ssFitTimerRef.current)
          const delay = Math.max(400, 1500 - (Date.now() - ssLastFitAtRef.current))
          ssFitTimerRef.current = window.setTimeout(() => {
            ssFitTimerRef.current = null
            const fitScr = ssLatestScreenRef.current
            const cur = secondScreenRef.current
            if (!fitScr || !cur.active || !cur.displayAttached || cur.resolutionMode === 'manual') return
            const spec = computeVirtualDisplaySpec(fitScr, cur.hiDPI !== false, cur.scaleMode || 'balanced')
            const needsResize =
              Math.abs(spec.width - Number(cur.width || 0)) > 16 ||
              Math.abs(spec.height - Number(cur.height || 0)) > 16 ||
              spec.orientation !== cur.direction
            if (!needsResize || !reconfigureSecondScreenRef.current) return
            ssLastFitAtRef.current = Date.now()
            if (secondScreenReconfigBusyRef.current) {
              secondScreenPendingScreenRef.current = fitScr
            } else {
              void reconfigureSecondScreenRef.current(spec.width, spec.height, spec.orientation, spec.scaleMode, fitScr)
            }
          }, delay)
        }
        const tok = ssCur.token
        if (tok && ssCur.displayAttached) {
          window.easyRemoteNative?.requestNativeKeyframe?.(`ss_${tok}`).catch(() => {})
          secondScreenFallbackRef.current?.pumpNow?.()
        }
        if (isJoin) {
          pushToast(
            'success',
            receiverInfo
              ? `「${receiverInfo.label}」(${receiverInfo.cssWidth}×${receiverInfo.cssHeight} @${receiverInfo.dpr}x) 已接入无线副屏`
              : '移动设备已接入无线副屏扩展桌面！'
          )
        }
        return
      }

      if (msg.type === 'second_screen:request_keyframe') {
        const tok = secondScreenRef.current.token
        if (tok) {
          window.easyRemoteNative?.requestNativeKeyframe?.(`ss_${tok}`).catch(() => {})
          secondScreenFallbackRef.current?.pumpNow?.()
        }
        return
      }

      if (msg.type === 'second_screen:rtc' && msg.token && msg.signal) {
        void secondScreenRtcSignalRef.current?.(
          String(msg.token),
          String(msg.receiverId || 'default'),
          msg.signal
        )
        return
      }

      if (msg.type === 'second_screen:client_left') {
        if (msg.receiverId) {
          stopSecondScreenRtcPeersRef.current?.(String(msg.receiverId))
        } else {
          stopSecondScreenRtcPeersRef.current?.()
        }
        const allGone = msg.remainingReceivers === undefined || Number(msg.remainingReceivers) === 0
        if (allGone || (msg.receiverId && String(msg.receiverId) === ssPrimaryReceiverRef.current)) {
          // The next receiver to report (or join) shapes the display from now on.
          ssPrimaryReceiverRef.current = null
          ssPrimaryScaleRef.current = null
        }
        if (allGone) {
          if (ssFitTimerRef.current !== null) window.clearTimeout(ssFitTimerRef.current)
          ssFitTimerRef.current = null
          setSecondScreen((prev) => ({ ...prev, clientConnected: false, receiverSecurity: undefined }))
          void detachSecondScreenDisplayRef.current?.('last_receiver_left')
        }
        return
      }

      if (msg.type === 'second_screen:input' && msg.payload && window.easyRemoteNative) {
        // Before a receiver's display exists there is nothing to drive: never inject into the main display.
        if (!secondScreenRef.current.displayAttached) return
        const res = await window.easyRemoteNative.injectInput({
          ...msg.payload,
          displayId: msg.virtualDisplayId || secondScreenRef.current.virtualDisplayId || 0,
        })
        if (res && res.trusted === false) {
          setAccessibilityTrusted(false)
          if (secondScreenRef.current.token) {
            replyClient.send({
              type: 'second_screen:toast',
              token: secondScreenRef.current.token,
              level: 'warn',
              message: 'Mac 未开启「辅助功能」权限，触控已被拦截；请在 Mac 系统设置中开启 Electron',
            })
          }
        }
        return
      }
    }

    const unsubMsg = client.onMessage(async (msg) => {
      if (await handleControllerSignalingMsg(msg, client)) {
        return
      }
      if (msg.type === 'peers:list' && Array.isArray(msg.peers)) {
        setLivePeers(msg.peers)
        if (Array.isArray(msg.offlineDevices)) {
          setOfflineBoundPeers(msg.offlineDevices)
        }
        const recordFn = window.easyRemoteNative?.peerRecordEndpoints
        if (recordFn) {
          for (const p of msg.peers) {
            if (!p || p.clientId === clientId || !p.publicKeyHex) continue
            if (!Array.isArray(p.directEndpoints) || p.directEndpoints.length === 0) continue
            const sig =
              p.directEndpoints
                .map((ep: any) => String(ep?.wsUrl || ''))
                .sort()
                .join('|') +
              '::' +
              String(p.workspaceId || '')
            if (recordedEndpointHashRef.current.get(p.publicKeyHex) === sig) continue
            recordedEndpointHashRef.current.set(p.publicKeyHex, sig)
            void recordFn({
              publicKeyHex: p.publicKeyHex,
              fingerprint: p.fingerprint || '',
              workspaceId: p.workspaceId || '',
              name: p.name || 'Polaris Peer',
              os: p.os || 'unknown',
              clientId: p.clientId || '',
              source: 'signaling-gossip',
              endpoints: p.directEndpoints,
            })
              .then((saved) => {
                if (saved?.ok && Array.isArray(saved.records)) {
                  setKnownPeerEndpoints(saved.records)
                }
              })
              .catch(() => {})
          }
        }
        return
      }

      if (msg.type === 'session:kicked') {
        authFsmHandlersRef.current.markAuthKicked('session_kicked')
        const curAcc = settingsRef.current.account || DEFAULT_SETTINGS.account
        updateSettings({ account: { ...curAcc, loggedIn: false, token: undefined }, clearAccountToken: true } as any)
        pushToast('warning', msg.message || '当前设备已被同账号其他端移除下线')
        return
      }

      if (msg.type === 'auth:required') {
        authFsmHandlersRef.current.markAuthExpired('auth_required')
        const curAcc = settingsRef.current.account || DEFAULT_SETTINGS.account
        if (curAcc.loggedIn || curAcc.token) {
          updateSettings({ account: { ...curAcc, loggedIn: false, token: undefined }, clearAccountToken: true } as any)
          pushToast('warning', msg.message || '当前节点账号登录凭证无效或已过期，请重新登录')
        }
        return
      }

      if (msg.type === 'local:action' && msg.requestId) {
        const handleLocalAction = createLocalActionHandler({
          clientId,
          devicesRef,
          portMappingsRef,
          settingsRef,
          addPortMappingRef,
          sendSignalingMessage: (payload) => client.send(payload),
        })
        await handleLocalAction(msg)
        return
      }

      if (String(msg.type || '').startsWith('account:device_') && isAuthorityHubClient(client)) {
        deviceAccountMessageRef.current(msg)
        return
      }

      if (msg.type === 'session:incoming') {
        const curSettings = settingsRef.current
        const localAccountId = curSettings.account?.loggedIn ? curSettings.account.accountId : ''
        // Account claims and hub-computed autoAccept are only meaningful from the authority hub.
        const fromAuthorityHub = isAuthorityHubClient(client)
        const isSameAccount = Boolean(
          fromAuthorityHub &&
            (msg.sameAccount || (localAccountId && msg.fromAccountId && localAccountId === msg.fromAccountId))
        )

        if (isSameAccount && !curSettings.allowSameAccountControl) {
          client.send({
            type: 'session:reject',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            message: '被控端已关闭「允许同账号免确认控制本设备」',
          })
          return
        }

        // Same-account unattended control (or verified assist-code match): auto-accept like UURemote.
        let autoAcceptOk = Boolean(fromAuthorityHub && msg.autoAccept && (!isSameAccount || curSettings.allowSameAccountControl))
        // P6 (D2): "same account" is the controller's certificate checked here, not the cloud's word. Controllers or
        // servers without certificates keep the old behaviour for one release unless requireDeviceCert is on; a
        // certificate that fails (other account, revoked, forged) never auto-accepts and falls back to asking.
        if (autoAcceptOk && isSameAccount && msg.reason !== 'assist_code' && window.easyRemoteNative?.peerVerifyChallenge) {
          const certVer = msg.peerAuth?.accountCert
            ? await window.easyRemoteNative
                .peerVerifyChallenge({
                  peerAuth: msg.peerAuth,
                  sessionId: msg.sessionId,
                  fromClientId: msg.fromClientId,
                  targetClientId: clientId,
                })
                .catch(() => null)
            : null
          const hostEnrolled = deviceEnrollmentStatusRef.current === 'active'
          if (certVer?.accountVerified) {
            // verified by this device: proceed
          } else if (msg.peerAuth?.accountCert && hostEnrolled) {
            autoAcceptOk = false
          } else if (curSettings.requireDeviceCert) {
            autoAcceptOk = false
          } else if (!legacySameAccountNoticeRef.current.has(msg.fromClientId)) {
            legacySameAccountNoticeRef.current.add(msg.fromClientId)
            pushToast('info', `「${msg.fromName || '对方设备'}」版本较旧，未带设备凭证，本次仍按同账号免确认放行`)
          }
        }
        if (autoAcceptOk) {
          if (isElectronRuntime) {
            const hostE2e = await hostE2eAccept(msg.sessionId, msg.fromClientId, msg.peerAuth)
            if (!hostE2e.ok) {
              refuseForE2e(client, msg.fromClientId, msg.sessionId, msg.fromName, hostE2e.reason)
              return
            }
            ensureStunProbedLazily()
            if (activeHostSessionIdRef.current && activeHostSessionIdRef.current !== msg.sessionId) {
              teardownHostSession('takeover_handoff')
            }
            activeHostSessionIdRef.current = msg.sessionId
            activeHostPeerIdRef.current = msg.fromClientId
            grantHostSession(
              msg.sessionId,
              msg.fromClientId,
              client,
              msg.fromVerifiedPublicKeyHex,
              effectiveHostPermission(msg.mode)
            )
            activeHostSignalClientRef.current = client
            activeHostRtcRef.current = hostRtc
            const info = await window.easyRemoteNative?.getSystemInfo?.().catch(() => null)
            if (info) {
              const granted = info.screenRecordingStatus === 'granted'
              screenRecordingGrantedRef.current = granted
              setScreenRecordingGranted(granted)
            }
            upsertControlledSession({
              sessionId: msg.sessionId,
              fromClientId: msg.fromClientId,
              fromName: msg.fromName,
              mode: msg.mode || 'control',
              sameAccount: isSameAccount,
              startedAt: Date.now(),
              identityLevel: hostE2e.level,
              e2eVerificationCode: hostE2e.verificationCode,
            })
            void hostRtc.preacquireDisplayStream().catch(() => {})
            client.send({
              type: 'session:accept',
              grantedMode: hostGrantRef.current?.permission === 'view' ? 'view' : 'control',
              toClientId: msg.fromClientId,
              sessionId: msg.sessionId,
              ...(buildHostIdentityPayload(false) ? { hostIdentity: buildHostIdentityPayload(false) } : {}),
              ...(hostE2e.hostAuth ? { hostAuth: hostE2e.hostAuth } : {}),
            })
            pushToast(
              'info',
              `已自动接受「${msg.fromName}」的${isSameAccount ? '同账号免确认' : '验证码'}远程连接`
            )
            return
          }
          // Browser runtime requires a user gesture for getDisplayMedia().
          setIncomingRequest({
            sessionId: msg.sessionId,
            fromClientId: msg.fromClientId,
            fromName: msg.fromName,
            fromOs: msg.fromOs,
            fromPublicKeyHex: msg.fromPublicKeyHex || msg.peerAuth?.publicKeyHex,
          fromVerifiedPublicKeyHex: msg.fromVerifiedPublicKeyHex || '',
            fromFingerprint: msg.fromFingerprint || msg.peerAuth?.fingerprint,
            fromWorkspaceId: msg.fromWorkspaceId,
            peerAuth: msg.peerAuth || null,
            mode: msg.mode || 'control',
            sameAccount: isSameAccount,
            reason: 'web_gesture',
          })
          return
        }

        // Zero-Server Ed25519 Workspace Root CA / Pairwise Trusted Peer Verification
        if (!isSameAccount && msg.peerAuth?.publicKeyHex && window.easyRemoteNative?.peerVerifyChallenge) {
          const ver = await window.easyRemoteNative
            .peerVerifyChallenge({
              peerAuth: msg.peerAuth,
              sessionId: msg.sessionId,
              fromClientId: msg.fromClientId,
              targetClientId: clientId,
            })
            .catch(() => null)

          if (ver?.revoked) {
            client.send({
              type: 'session:reject',
              toClientId: msg.fromClientId,
              sessionId: msg.sessionId,
              message: '该设备工作区证书已被吊销',
            })
            pushToast('warning', `已拦截已吊销设备「${msg.fromName}」的连接请求`)
            void window.easyRemoteNative?.peerGetIdentity?.().then((res) => {
              if (res?.ok && res.workspace) setWorkspaceCa(res.workspace)
            })
            return
          }

          if (ver?.ok && ver.trusted && ver.permission !== 'second-screen') {
            if (ver.trustSource === 'workspace-ca') {
              void window.easyRemoteNative?.peerGetIdentity?.().then((res) => {
                if (res?.ok && res.workspace) setWorkspaceCa(res.workspace)
              })
            }
            if (isElectronRuntime) {
              const hostE2e = await hostE2eAccept(msg.sessionId, msg.fromClientId, msg.peerAuth)
              if (!hostE2e.ok) {
                refuseForE2e(client, msg.fromClientId, msg.sessionId, msg.fromName, hostE2e.reason)
                return
              }
              ensureStunProbedLazily()
              if (activeHostSessionIdRef.current && activeHostSessionIdRef.current !== msg.sessionId) {
                teardownHostSession('takeover_handoff')
              }
              activeHostSessionIdRef.current = msg.sessionId
              activeHostPeerIdRef.current = msg.fromClientId
              grantHostSession(
                msg.sessionId,
                msg.fromClientId,
                client,
                msg.fromVerifiedPublicKeyHex,
                effectiveHostPermission(msg.mode, ver.permission)
              )
              activeHostSignalClientRef.current = client
              activeHostRtcRef.current = hostRtc
              const info = await window.easyRemoteNative?.getSystemInfo?.().catch(() => null)
              if (info) {
                const granted = info.screenRecordingStatus === 'granted'
                screenRecordingGrantedRef.current = granted
                setScreenRecordingGranted(granted)
              }
              upsertControlledSession({
                sessionId: msg.sessionId,
                fromClientId: msg.fromClientId,
                fromName: msg.fromName,
                mode: msg.mode || 'control',
                sameAccount: false,
                startedAt: Date.now(),
                identityLevel: hostE2e.level,
                e2eVerificationCode: hostE2e.verificationCode,
              })
              void hostRtc.preacquireDisplayStream().catch(() => {})
              client.send({
                type: 'session:accept',
                grantedMode: hostGrantRef.current?.permission === 'view' ? 'view' : 'control',
                toClientId: msg.fromClientId,
                sessionId: msg.sessionId,
                ...(buildHostIdentityPayload(false) ? { hostIdentity: buildHostIdentityPayload(false) } : {}),
                ...(hostE2e.hostAuth ? { hostAuth: hostE2e.hostAuth } : {}),
              })
              pushToast(
                'info',
                `已通过 Ed25519 ${ver.trustSource === 'workspace-ca' ? '设备组证书' : '信任密钥'}自动接受「${msg.fromName}」的连接`
              )
              return
            }
          }
        }

        incomingHostSignalClientRef.current = client
        incomingHostRtcRef.current = hostRtc
        const fromFp = msg.fromFingerprint || msg.peerAuth?.fingerprint || ''
        const fromPub = msg.fromPublicKeyHex || msg.peerAuth?.publicKeyHex || ''
        setIncomingRequest({
          sessionId: msg.sessionId,
          fromClientId: msg.fromClientId,
          fromName: msg.fromName,
          fromOs: msg.fromOs,
          fromPublicKeyHex: fromPub,
          fromVerifiedPublicKeyHex: msg.fromVerifiedPublicKeyHex || '',
          fromFingerprint: fromFp,
          fromWorkspaceId: msg.fromWorkspaceId,
          peerAuth: msg.peerAuth || null,
          mode: msg.mode || 'control',
          sameAccount: false,
          verifyCode: computeVisualVerifyCode(
            deviceIdentityRef.current?.fingerprint || deviceIdentityRef.current?.publicKeyHex || clientId,
            fromFp || fromPub || msg.fromClientId
          ),
          isLanDirect: Boolean(msg.isLanDirect),
          reason: msg.reason || 'confirmation',
        })
        return
      }

      if (msg.type === 'session:peer_reconnecting') {
        const slot = msg.sessionId ? sessionPoolRef.current.get(msg.sessionId) : null
        if (slot) {
          slot.runtime.connectionState = 'disconnected'
          slot.runtime.reconnectOverlay = {
            active: true,
            attempt: 1,
            maxAttempts: 5,
            message: msg.message || '对端网络波动，正在尝试 12 秒内无感重连...',
          }
          if (sessionPoolRef.current.activeSessionId === slot.sessionId) {
            setConnectionState('disconnected')
            setReconnectOverlay(slot.runtime.reconnectOverlay)
            transitionSessionFsm(REMOTE_SESSION_STATES.RECONNECTING, { reason: 'peer_reconnecting' })
          }
        } else if (activeHostSessionIdRef.current === msg.sessionId) {
          pushToast('info', msg.message || '主控端网络波动，等待 12 秒内恢复...')
        }
        return
      }

      if (msg.type === 'session:resume' && msg.sessionId && msg.fromClientId) {
        if (
          activeHostSessionIdRef.current === msg.sessionId &&
          isGrantedHostPeer(msg.fromClientId, client, msg.sessionId)
        ) {
          activeHostPeerIdRef.current = msg.fromClientId
          void hostRtc.preacquireDisplayStream().catch(() => {})
          client.send({
            type: 'session:accept',
            grantedMode: hostGrantRef.current?.permission === 'view' ? 'view' : 'control',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            resumed: true,
          })
        }
        return
      }

      if (typeof msg.type === 'string' && msg.type.startsWith('second_screen:')) {
        await secondScreenHubHandlerRef.current?.(msg, client)
        return
      }

      if (msg.type === 'relay:channel' && msg.payload) {
        if (msg.payload.type === 'transport:switch_relay') {
          if (!isGrantedHostPeer(msg.fromClientId, client)) return
          activeHostPeerIdRef.current = msg.fromClientId
          hostRtc.switchToRelay('host')
          return
        }
        if (!isSessionCounterpart(msg.fromClientId, client)) return
        handleIncomingControl(msg.payload, msg.fromClientId)
        return
      }

      if (msg.type === 'session:reject' || msg.type === 'session:error') {
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          (msg.fromClientId &&
            sessionPoolRef.current.list().find((s) => s.session.remoteClientId === msg.fromClientId)) ||
          sessionPoolRef.current.getActive()
        if (targetSlot) {
          teardownControllerSlot(targetSlot.sessionId, {
            reason: msg.type,
            toastMessage: msg.message || '对方拒绝了远程连接',
            toastType: 'error',
          })
        } else {
          closeSessionFsm(msg.type)
          pendingControllerSessionRef.current = null
          setReconnectOverlay(null)
          pushToast('error', msg.message || '对方拒绝了远程连接')
        }
        return
      }

      if (msg.type === 'session:close') {
        const isHostClose = Boolean(
          activeHostSessionIdRef.current &&
            (!msg.sessionId || msg.sessionId === activeHostSessionIdRef.current)
        )
        const ctrlSlot = msg.sessionId
          ? sessionPoolRef.current.get(msg.sessionId)
          : msg.fromClientId
            ? sessionPoolRef.current.list().find((s) => s.session.remoteClientId === msg.fromClientId) || null
            : sessionPoolRef.current.getActive()
        if (!isHostClose && !ctrlSlot) {
          return
        }
        const closeReason = msg.reason === 'peer_disconnect' ? 'peer_disconnect' : 'remote_close'
        if (isHostClose) {
          teardownHostSession(closeReason, {
            lockHost: Boolean(msg.lockHost),
            expectedSessionId: msg.sessionId,
          })
          pushToast(
            msg.reason === 'peer_disconnect' ? 'warning' : 'info',
            msg.message || '主控端已结束远程会话'
          )
        }
        if (ctrlSlot) {
          teardownControllerSlot(ctrlSlot.sessionId, {
            reason: closeReason,
            toastMessage: msg.message || '对端已结束远程会话',
            toastType: msg.reason === 'peer_disconnect' ? 'warning' : 'info',
          })
        }
        return
      }

      if (msg.type === 'webrtc:offer') {
        if (!msg.sessionId || !isGrantedHostPeer(msg.fromClientId, client, msg.sessionId)) {
          // Never answer an offer for a session this endpoint has not accepted (screen + input would be exposed).
          client.send({
            type: 'session:reject',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            message: '被控端未授权该会话，请重新发起连接',
          })
          return
        }
        // A re-offer from the granted controller restores the session: cancel any ICE-disconnect grace expiry.
        if (hostGrantRef.current) hostGrantRef.current.expiresAt = 0
        try {
          if (activeHostSessionIdRef.current && msg.sessionId && activeHostSessionIdRef.current !== msg.sessionId) {
            teardownHostSession('takeover_handoff')
          } else if (activeHostPeerIdRef.current && activeHostPeerIdRef.current !== msg.fromClientId) {
            stopHostAuxLoops()
          }
          if (!msg.iceRestart) {
            hostSessionGenRef.current += 1
          }
          const offerGen = hostSessionGenRef.current
          if (msg.sessionId) {
            activeHostSessionIdRef.current = msg.sessionId
          }
          activeHostPeerIdRef.current = msg.fromClientId
          activeHostSignalClientRef.current = client
          activeHostRtcRef.current = hostRtc
          if (isElectronRuntime && !screenRecordingGrantedRef.current) {
            client.send({
              type: 'channel:event',
              toClientId: msg.fromClientId,
              payload: { type: 'capture:untrusted' },
            })
          }
          await hostRtc.handleOfferAsHost(msg.sessionId, msg.fromClientId, msg.sdp, {
            forceTurnRelay: Boolean(msg.forceTurnRelay),
            iceRestart: Boolean(msg.iceRestart),
            bind: msg.bind,
          })
          if (
            isElectronRuntime &&
            !msg.iceRestart &&
            hostSessionGenRef.current === offerGen &&
            activeHostPeerIdRef.current === msg.fromClientId
          ) {
            startHostCursorAndAudio(msg.fromClientId)
          }
        } catch (err: any) {
          const reason = err?.message || '用户取消了授权或缺少屏幕录制权限'
          pushToast('error', `共享屏幕失败：${reason}`)
          client.send({
            type: 'session:reject',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            message: `被控端屏幕采集失败：${reason}`,
          })
        }
        return
      }

      if (msg.type === 'webrtc:answer') {
        const targetSlot =
          (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
          sessionPoolRef.current.getActive()
        await targetSlot?.runtime.rtc.handleAnswer(msg.sdp, msg.sessionId, msg.bind)
        return
      }

      if (msg.type === 'webrtc:ice') {
        const isForHost = Boolean(
          (msg.sessionId && msg.sessionId === activeHostSessionIdRef.current) ||
            (!msg.sessionId && msg.fromClientId && msg.fromClientId === activeHostPeerIdRef.current)
        )
        if (isForHost) {
          await hostRtc.handleIceCandidate(msg.candidate, msg.sessionId)
        } else {
          const targetSlot =
            (msg.sessionId && sessionPoolRef.current.get(msg.sessionId)) ||
            sessionPoolRef.current.getActive()
          await targetSlot?.runtime.rtc.handleIceCandidate(msg.candidate, msg.sessionId)
        }
        return
      }

      if (msg.type === 'channel:event' && msg.payload) {
        if (!isSessionCounterpart(msg.fromClientId, client) && !isHostRpcAuthorized(msg, client)) return
        if (msg.payload.type === 'term:output') {
          for (const fn of remoteTermListenersRef.current) {
            fn({ termId: msg.payload.termId, data: msg.payload.data })
          }
          return
        }
        if (msg.payload.type === 'term:exit') {
          for (const fn of remoteTermExitListenersRef.current) {
            fn({ termId: msg.payload.termId, code: Number(msg.payload.code ?? 0) })
          }
          return
        }
        if (msg.payload.type === 'chrome:frame') {
          for (const fn of remoteChromeFrameListenersRef.current) {
            fn({
              targetId: msg.payload.targetId,
              data: msg.payload.data,
              width: msg.payload.width,
              height: msg.payload.height,
              ts: msg.payload.ts,
              frameSeq: msg.payload.frameSeq,
              droppedFrames: msg.payload.droppedFrames,
              windowSize: msg.payload.windowSize,
              inFlight: msg.payload.inFlight,
              ackRttMs: msg.payload.ackRttMs,
            })
          }
          return
        }
        if (msg.payload.type === 'chrome:state') {
          for (const fn of remoteChromeStateListenersRef.current) {
            fn(msg.payload as any)
          }
          return
        }
        if (msg.payload.type === 'chrome:stopped') {
          for (const fn of remoteChromeStoppedListenersRef.current) {
            fn({ reason: msg.payload.reason, code: msg.payload.code })
          }
          return
        }
        if (msg.payload.type === 'plugin:frame') {
          for (const fn of remotePluginFrameListenersRef.current) {
            fn(msg.payload as any)
          }
          return
        }
        if (msg.payload.type === 'plugin:terminal') {
          for (const fn of remotePluginTermListenersRef.current) {
            fn(msg.payload as any)
          }
          return
        }
        if (msg.payload.type === 'plugin:state') {
          for (const fn of remotePluginStateListenersRef.current) {
            fn(msg.payload as any)
          }
          return
        }
        if (msg.payload.type === 'plugin:stopped') {
          for (const fn of remotePluginStoppedListenersRef.current) {
            fn(msg.payload as any)
          }
          return
        }
        if (msg.payload.type === 'port:data') {
          const conn = localTunnelConnsRef.current.get(msg.payload.connId)
          if (conn && msg.payload.base64) {
            recordRuleBytes(conn.ruleId, Math.floor(String(msg.payload.base64).length * 0.75))
            window.easyRemoteNative?.portWriteLocal(conn.ruleId, msg.payload.connId, msg.payload.base64).catch(() => {})
          }
          return
        }
        if (msg.payload.type === 'port:closed') {
          const conn = localTunnelConnsRef.current.get(msg.payload.connId)
          if (conn) {
            localTunnelConnsRef.current.delete(msg.payload.connId)
            window.easyRemoteNative?.portCloseLocal(conn.ruleId, msg.payload.connId).catch(() => {})
          }
          return
        }
        if (msg.payload.type === 'control:untrusted') {
          const slot =
            (msg.fromClientId &&
              sessionPoolRef.current.list().find((s) => s.session.remoteClientId === msg.fromClientId)) ||
            sessionPoolRef.current.getActive()
          if (slot) slot.runtime.remoteControlUntrusted = true
          if (!slot || slot.sessionId === sessionPoolRef.current.activeSessionId) {
            setRemoteControlUntrusted(true)
          }
          return
        }
        if (msg.payload.type === 'capture:untrusted') {
          const slot =
            (msg.fromClientId &&
              sessionPoolRef.current.list().find((s) => s.session.remoteClientId === msg.fromClientId)) ||
            sessionPoolRef.current.getActive()
          if (slot) slot.runtime.remoteCaptureUntrusted = true
          if (!slot || slot.sessionId === sessionPoolRef.current.activeSessionId) {
            setRemoteCaptureUntrusted(true)
          }
          return
        }
        if (msg.payload.type === 'privacy:dismissed') {
          const targetSlot =
            (msg.payload.sessionId && sessionPoolRef.current.get(msg.payload.sessionId)) ||
            (msg.fromClientId &&
              sessionPoolRef.current.list().find((s) => s.session.remoteClientId === msg.fromClientId)) ||
            sessionPoolRef.current.getActive()
          if (targetSlot) {
            updateControllerSlotSession(targetSlot.sessionId, { privacyMode: 'off' })
          }
          pushToast('warning', '被控端已通过本地快捷键退出隐私防偷窥模式')
          return
        }
        if (msg.payload.type === 'stream:reconfigured') {
          const desc =
            msg.payload.width && msg.payload.height
              ? `${msg.payload.width}×${msg.payload.height}`
              : ''
          const fpsTxt = msg.payload.fps ? `${msg.payload.fps} FPS` : ''
          pushToast('success', `远端串流已切换 ${[desc, fpsTxt].filter(Boolean).join(' · ')}`)
          return
        }
        handleIncomingControl(msg.payload, msg.fromClientId)
        return
      }

      // Handle incoming RPC requests when acting as host
      if (msg.type === 'channel:rpc' && msg.requestId) {
        if (!isHostRpcAuthorized(msg, client)) {
          client.send({
            type: 'channel:rpc_response',
            toClientId: msg.fromClientId,
            requestId: msg.requestId,
            ok: false,
            error: '未授权：请先建立远程会话，或使用同账号 / 已配对设备访问',
          })
          return
        }
        executeHostRpc(msg.action, msg.payload || {}, msg.fromClientId, (ok, dataOrErr) => {
          client.send({
            type: 'channel:rpc_response',
            toClientId: msg.fromClientId,
            requestId: msg.requestId,
            ok,
            data: ok ? dataOrErr : undefined,
            error: ok ? undefined : String(dataOrErr),
          })
        })
      }
    })

    const holdCloudBoot =
      !isElectronRuntime &&
      isRemoteCloudUrl(settings.signalingUrl) &&
      !settings.account?.loggedIn &&
      !settings.signalingToken
    if (!holdCloudBoot) {
      client.connect()
    }
    return () => {
      if (secondScreenWatchdogRef.current !== null) {
        window.clearTimeout(secondScreenWatchdogRef.current)
        secondScreenWatchdogRef.current = null
      }
      if (secondScreenFallbackRef.current) {
        if (secondScreenFallbackRef.current.timer !== null) {
          window.clearInterval(secondScreenFallbackRef.current.timer)
        }
        if (secondScreenFallbackRef.current.watchdogTimer !== null) {
          window.clearTimeout(secondScreenFallbackRef.current.watchdogTimer)
        }
        secondScreenFallbackRef.current.stream?.getTracks().forEach((t) => t.stop())
        if (secondScreenFallbackRef.current.video) {
          secondScreenFallbackRef.current.video.srcObject = null
          secondScreenFallbackRef.current.video.remove()
        }
        secondScreenFallbackRef.current = null
      }
      stopHostAuxLoops()
      activeHostSessionIdRef.current = null
      activeHostPeerIdRef.current = null
      unsubStatus()
      unsubAuthRejected()
      unsubTerm?.()
      unsubTermExit?.()
      unsubChromeFrame?.()
      unsubChromeState?.()
      unsubChromeStopped?.()
      unsubPluginFrame?.()
      unsubPluginTerm?.()
      unsubPluginState?.()
      unsubPluginStopped?.()
      unsubRemotePortData?.()
      unsubRemotePortClosed?.()
      unsubLocalPortConnect?.()
      unsubLocalPortData?.()
      unsubLocalPortClosed?.()
      unsubLocalPortStats?.()
      unsubMedia?.()
      unsubPrivacy?.()
      unsubMsg()
      for (const slot of sessionPoolRef.current.clear()) {
        slot.runtime.nativeMediaTransport?.close()
        slot.runtime.rtc.cleanup()
      }
      rtcRef.current = null
      hostRtc.cleanup()
      peerPool.dispose()
      if (peerPoolRef.current === peerPool) peerPoolRef.current = null
      controllerMsgHandlerRef.current = null
      client.disconnect()
    }
  }, [])

  // Update signaling URL or auth token when changed in settings
  useEffect(() => {
    // Credentials (hub token, account token, assist code) only go to the user's authority hub. A peer device's LAN
    // hub or a direct-connect target never sees them (it could replay the account token against the cloud).
    const authority = isAuthoritySignalingUrl(settings.signalingUrl, settings)
    const accTok = authority && settings.account?.loggedIn ? settings.account.token || '' : ''
    const holdCloud =
      !isElectronRuntime &&
      isRemoteCloudUrl(settings.signalingUrl) &&
      !settings.account?.loggedIn &&
      !settings.signalingToken
    const tokenForUrl = authority ? settings.signalingToken || '' : ''
    const primary = primaryClientRef.current
    primary?.setCredentialPolicy({ accountToken: authority, assistCode: authority })
    primary?.setUrl(settings.signalingUrl, tokenForUrl, accTok, !holdCloud)
    // Pointing at this device's own LAN hub: the IPC client carries that traffic, the socket stays down.
    if (ownHubPrimaryRef.current) primary?.disconnect()
  }, [
    isElectronRuntime,
    settings.networkMode,
    settings.cloudSignalingUrl,
    settings.selfHostedSignalingUrl,
    settings.directConnectSignalingUrl,
    settings.backboneNodes,
    settings.signalingUrl,
    settings.signalingToken,
    settings.account?.loggedIn,
    settings.account?.token,
  ])

  // This device's app on its own LAN hub over IPC (D1b): inbound LAN sessions, second screen and CLI local
  // actions arrive here, whichever hub the main signaling follows.
  useEffect(() => {
    if (!configLoaded || !isElectronRuntime || standaloneDesktop || !lanHostStatus?.running) return
    if (lanHostStatus.externalServerDetected || !IpcHubClient.isSupported()) return

    const lanClient = new IpcHubClient()
    const lanHostRtc = new WebRTCSessionManager(lanClient)
    lanHostRtc.setBindingHooks(makeSdpBindingHooks((sid, reason) => e2eHostMismatchRef.current?.(sid, reason)))
    if (preferredStunUrlsRef.current.length > 0) {
      lanHostRtc.setPreferredStunServers(preferredStunUrlsRef.current)
    }
    lanHostRtc.setCustomRelayServers(
      toRtcIceServers(settingsRef.current.customRelayServers || []),
      settingsRef.current.preferCustomRelayFirst !== false
    )
    // D3: a LAN-signaled session may still need TURN (client isolation); credentials come from the authority cloud.
    applyRtcPathPolicy(lanHostRtc, settingsRef.current)
    const lanIceEndpoint = authorityIceEndpointRef.current
    if (lanIceEndpoint) {
      lanHostRtc.setAuthorityIceEndpoint(lanIceEndpoint.httpBase, lanIceEndpoint.relayTok, lanIceEndpoint.accTok)
    }
    lanHostRtc.onControlMessage = (ctrlMsg) => {
      hostControlHandlerRef.current?.(ctrlMsg, activeHostPeerIdRef.current || undefined)
    }
    lanHostRtc.onChannelRpc = (reqId, channelName, action, payload) => {
      hostRpcExecutorRef.current?.(
        action,
        payload || {},
        activeHostPeerIdRef.current || '',
        (ok, dataOrErr) => {
          lanHostRtc.replyChannelRpc(channelName, reqId, ok, dataOrErr)
        },
        hostChannelVia()
      )
    }
    lanHostRtc.onLocalKeyframeRequest = () => {
      window.easyRemoteNative?.requestNativeKeyframe?.('main-remote').catch(() => {})
    }
    lanHostRtc.onMicAudioPacket = ({ base64, sampleRate }) => {
      if (!hostMicPlayerRef.current) {
        hostMicPlayerRef.current = new NativeAudioPlayer()
      }
      hostMicPlayerRef.current.setConfig(true, 90)
      hostMicPlayerRef.current.feedPcmInt16Base64(base64, sampleRate || 16000, 1)
    }
    lanHostRtc.onHostPeerDisconnected = (sid) => {
      const closed = teardownHostSessionRef.current?.('host_ice_disconnected', { expectedSessionId: sid })
      if (!closed && activeHostSessionIdRef.current === sid) {
        activeHostSessionIdRef.current = null
        activeHostPeerIdRef.current = null
        hostStopAuxLoopsRef.current?.()
        setControlledSessions((prev) => prev.filter((s) => s.sessionId !== sid))
      }
    }
    if (localRegisterPayloadRef.current) {
      lanClient.setRegisterPayload(localRegisterPayloadRef.current as any)
    }
    lanSelfClientRef.current = lanClient
    setLanSelfClient(lanClient)

    const makeLanHostIdentity = (trustedByHost = false) => {
      const id = deviceIdentityRef.current
      if (!id?.publicKeyHex) return undefined
      const localDev = devicesRef.current.find((d) => d.isLocal) ?? devicesRef.current[0]
      const ws = workspaceCaRef.current
      return {
        publicKeyHex: id.publicKeyHex,
        fingerprint: id.fingerprint || '',
        name: localDev?.name || 'Polaris Peer',
        os: localDev?.os || 'macos',
        workspaceId: ws?.configured ? ws.workspaceId || '' : '',
        directEndpoints: directEndpointsRef.current || [],
        trustedByHost,
      }
    }

    const unsubLanMsg = lanClient.onMessage(async (msg) => {
      if (typeof msg.type === 'string' && msg.type.startsWith('second_screen:')) {
        await secondScreenHubHandlerRef.current?.(msg, lanClient)
        return
      }
      if (msg.type === 'local:action' && msg.requestId) {
        const handleLocalAction = createLocalActionHandler({
          clientId,
          devicesRef,
          portMappingsRef,
          settingsRef,
          addPortMappingRef,
          sendSignalingMessage: (payload) => lanClient.send(payload),
        })
        await handleLocalAction(msg)
        return
      }
      if (ownHubPrimaryRef.current) {
        // The main signaling is this hub: controller-side traffic and the peer list come through here too.
        if (await controllerMsgHandlerRef.current?.(msg, lanClient)) return
        if (msg.type === 'peers:list' && Array.isArray(msg.peers)) {
          setLivePeers(msg.peers)
          if (Array.isArray(msg.offlineDevices)) setOfflineBoundPeers(msg.offlineDevices)
          return
        }
      }
      if (msg.type === 'session:incoming') {
        // The LAN hub cannot verify accounts: ignore its sameAccount / autoAccept / fromAccountId claims entirely.
        // Auto-accept only after this device verifies the peer's Ed25519 trust locally; otherwise ask the user.
        const isSameAccount = false
        let verifiedAuto = false
        let verifiedPermission: string | undefined
        if (msg.peerAuth?.publicKeyHex && window.easyRemoteNative?.peerVerifyChallenge) {
          const ver = await window.easyRemoteNative
            .peerVerifyChallenge({
              peerAuth: msg.peerAuth,
              sessionId: msg.sessionId,
              fromClientId: msg.fromClientId,
              targetClientId: clientId,
            })
            .catch(() => null)
          if (ver?.revoked) {
            lanClient.send({ type: 'session:reject', toClientId: msg.fromClientId, sessionId: msg.sessionId, message: '设备证书已被吊销' })
            return
          }
          // A key trusted only for second screen never gets the main desktop without the user saying so.
          if (ver?.ok && ver.trusted && ver.permission !== 'second-screen') {
            verifiedAuto = true
            verifiedPermission = ver.permission
          }
        }
        if (verifiedAuto) {
          const hostE2e = await hostE2eAccept(msg.sessionId, msg.fromClientId, msg.peerAuth)
          if (!hostE2e.ok) {
            refuseForE2e(lanClient, msg.fromClientId, msg.sessionId, msg.fromName, hostE2e.reason)
            return
          }
          if (activeHostSessionIdRef.current && activeHostSessionIdRef.current !== msg.sessionId) {
            teardownHostSessionRef.current?.('takeover_handoff')
          }
          activeHostSessionIdRef.current = msg.sessionId
          activeHostPeerIdRef.current = msg.fromClientId
          grantHostSession(
            msg.sessionId,
            msg.fromClientId,
            lanClient,
            msg.fromVerifiedPublicKeyHex,
            effectiveHostPermission(msg.mode, verifiedPermission)
          )
          activeHostSignalClientRef.current = lanClient
          activeHostRtcRef.current = lanHostRtc
          const info = await window.easyRemoteNative?.getSystemInfo?.().catch(() => null)
          if (info) {
            const granted = info.screenRecordingStatus === 'granted'
            screenRecordingGrantedRef.current = granted
            setScreenRecordingGranted(granted)
          }
          setControlledSessions((prev) => [
            {
              sessionId: msg.sessionId,
              fromClientId: msg.fromClientId,
              fromName: msg.fromName || '局域网直连设备',
              mode: msg.mode || 'control',
              sameAccount: isSameAccount,
              startedAt: Date.now(),
              identityLevel: hostE2e.level,
              e2eVerificationCode: hostE2e.verificationCode,
            },
            ...prev.filter((s) => s.sessionId !== msg.sessionId),
          ])
          void lanHostRtc.preacquireDisplayStream().catch(() => {})
          lanClient.send({
            type: 'session:accept',
            grantedMode: hostGrantRef.current?.permission === 'view' ? 'view' : 'control',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            ...(makeLanHostIdentity(false) ? { hostIdentity: makeLanHostIdentity(false) } : {}),
            ...(hostE2e.hostAuth ? { hostAuth: hostE2e.hostAuth } : {}),
          })
          pushToast('info', `已接受「${msg.fromName}」的局域网直连控制`)
          return
        }
        incomingHostSignalClientRef.current = lanClient
        incomingHostRtcRef.current = lanHostRtc
        const fromFp = msg.fromFingerprint || msg.peerAuth?.fingerprint || ''
        const fromPub = msg.fromPublicKeyHex || msg.peerAuth?.publicKeyHex || ''
        setIncomingRequest({
          sessionId: msg.sessionId,
          fromClientId: msg.fromClientId,
          fromName: msg.fromName || '局域网设备',
          fromOs: msg.fromOs || 'macos',
          fromPublicKeyHex: fromPub,
          fromVerifiedPublicKeyHex: msg.fromVerifiedPublicKeyHex || '',
          fromFingerprint: fromFp,
          fromWorkspaceId: msg.fromWorkspaceId,
          peerAuth: msg.peerAuth || null,
          mode: msg.mode || 'control',
          sameAccount: false,
          verifyCode: computeVisualVerifyCode(
            deviceIdentityRef.current?.fingerprint || deviceIdentityRef.current?.publicKeyHex || clientId,
            fromFp || fromPub || msg.fromClientId
          ),
          isLanDirect: true,
          reason: msg.reason || 'confirmation',
        })
        return
      }
      if (msg.type === 'session:resume' && msg.sessionId && msg.fromClientId) {
        if (
          activeHostSessionIdRef.current === msg.sessionId &&
          isGrantedHostPeer(msg.fromClientId, lanClient, msg.sessionId)
        ) {
          activeHostPeerIdRef.current = msg.fromClientId
          activeHostSignalClientRef.current = lanClient
          activeHostRtcRef.current = lanHostRtc
          void lanHostRtc.preacquireDisplayStream().catch(() => {})
          lanClient.send({
            type: 'session:accept',
            grantedMode: hostGrantRef.current?.permission === 'view' ? 'view' : 'control',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            resumed: true,
          })
        }
        return
      }
      if (msg.type === 'session:control_mode') {
        if (!isGrantedHostPeer(msg.fromClientId, lanClient)) return
        hostControlHandlerRef.current?.({ type: 'session:control_mode', mode: msg.mode }, msg.fromClientId)
        return
      }
      if (msg.type === 'webrtc:offer') {
        if (!msg.sessionId || !isGrantedHostPeer(msg.fromClientId, lanClient, msg.sessionId)) {
          lanClient.send({
            type: 'session:reject',
            toClientId: msg.fromClientId,
            sessionId: msg.sessionId,
            message: '被控端未授权该会话，请重新发起连接',
          })
          return
        }
        if (hostGrantRef.current) hostGrantRef.current.expiresAt = 0
        if (activeHostSessionIdRef.current && msg.sessionId && activeHostSessionIdRef.current !== msg.sessionId) {
          teardownHostSessionRef.current?.('takeover_handoff')
        }
        if (!msg.iceRestart) hostSessionGenRef.current += 1
        const offerGen = hostSessionGenRef.current
        if (msg.sessionId) activeHostSessionIdRef.current = msg.sessionId
        activeHostPeerIdRef.current = msg.fromClientId
        activeHostSignalClientRef.current = lanClient
        activeHostRtcRef.current = lanHostRtc
        if (isElectronRuntime && !screenRecordingGrantedRef.current) {
          lanClient.send({
            type: 'channel:event',
            toClientId: msg.fromClientId,
            payload: { type: 'capture:untrusted' },
          })
        }
        try {
          await lanHostRtc.handleOfferAsHost(msg.sessionId, msg.fromClientId, msg.sdp, {
            forceTurnRelay: Boolean(msg.forceTurnRelay),
            iceRestart: Boolean(msg.iceRestart),
            bind: msg.bind,
          })
          if (!msg.iceRestart && hostSessionGenRef.current === offerGen && activeHostPeerIdRef.current === msg.fromClientId) {
            hostCursorStartRef.current?.(msg.fromClientId)
          }
        } catch (err: any) {
          lanClient.send({ type: 'session:reject', toClientId: msg.fromClientId, sessionId: msg.sessionId, message: err?.message || '采集失败' })
        }
        return
      }
      if (msg.type === 'webrtc:ice' && activeHostRtcRef.current === lanHostRtc) {
        await lanHostRtc.handleIceCandidate(msg.candidate, msg.sessionId)
        return
      }
      if (
        msg.type === 'session:close' &&
        activeHostSessionIdRef.current === msg.sessionId &&
        isGrantedHostPeer(msg.fromClientId, lanClient)
      ) {
        const reason = msg.reason === 'peer_disconnect' ? 'peer_disconnect' : 'remote_close'
        teardownHostSessionRef.current?.(reason, {
          lockHost: Boolean(msg.lockHost),
          expectedSessionId: msg.sessionId,
        })
        pushToast(
          msg.reason === 'peer_disconnect' ? 'warning' : 'info',
          msg.message || '主控端已结束局域网直连会话'
        )
        return
      }
      if (msg.type === 'relay:channel' && msg.payload) {
        if (msg.payload.type === 'transport:switch_relay') {
          if (!isGrantedHostPeer(msg.fromClientId, lanClient)) return
          activeHostPeerIdRef.current = msg.fromClientId
          activeHostSignalClientRef.current = lanClient
          activeHostRtcRef.current = lanHostRtc
          lanHostRtc.switchToRelay('host')
          return
        }
        if (!isGrantedHostPeer(msg.fromClientId, lanClient) && !isHostRpcAuthorized(msg, lanClient)) return
        hostControlHandlerRef.current?.(msg.payload, msg.fromClientId)
        return
      }
      if (msg.type === 'channel:event' && msg.payload) {
        if (!isGrantedHostPeer(msg.fromClientId, lanClient) && !isHostRpcAuthorized(msg, lanClient)) return
        hostControlHandlerRef.current?.(msg.payload, msg.fromClientId)
        return
      }
      if (msg.type === 'channel:rpc' && msg.requestId) {
        if (!isHostRpcAuthorized(msg, lanClient)) {
          lanClient.send({
            type: 'channel:rpc_response',
            toClientId: msg.fromClientId,
            requestId: msg.requestId,
            ok: false,
            error: String(msg.action || '').startsWith('plugin:')
              ? 'NEED_PEER_TRUST: 该局域网节点尚未完成双向信任授权'
              : '未授权：请先建立局域网会话，或使用已配对设备访问',
          })
          return
        }
        hostRpcExecutorRef.current?.(msg.action, msg.payload || {}, msg.fromClientId, (ok, dataOrErr) => {
          if (
            ok &&
            msg.action === RPC_ACTIONS.PLUGIN_SESSION_START &&
            dataOrErr?.session?.sessionId
          ) {
            pluginSessionSignalMapRef.current.set(String(dataOrErr.session.sessionId), lanClient)
          }
          lanClient.send({
            type: 'channel:rpc_response',
            toClientId: msg.fromClientId,
            requestId: msg.requestId,
            ok,
            data: ok ? dataOrErr : undefined,
            error: ok ? undefined : String(dataOrErr),
          })
        })
      }
    })

    lanClient.connect()
    return () => {
      unsubLanMsg()
      if (lanSelfClientRef.current === lanClient) lanSelfClientRef.current = null
      setLanSelfClient((cur) => (cur === lanClient ? null : cur))
      lanHostRtc.cleanup()
      lanClient.disconnect()
    }
  }, [clientId, configLoaded, isElectronRuntime, lanHostStatus?.running, lanHostStatus?.externalServerDetected, pushToast, standaloneDesktop])

  // When the configured signaling URL is this device's own LAN hub, hold the socket and route control traffic
  // (session requests, RPC, controller slots) through the IPC client: a socket can no longer register as us there.
  const lanHostIpsKey = (lanHostStatus?.lanIps || []).join(',')
  useEffect(() => {
    const primary = primaryClientRef.current
    const port = lanHostStatus?.running ? Number(lanHostStatus.port || 0) : 0
    let own = false
    if (lanSelfClient && primary && port) {
      try {
        const u = new URL(String(settings.signalingUrl || '').trim())
        const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
        const local = new Set(['127.0.0.1', 'localhost', '::1', ...(lanHostStatus?.lanIps || [])])
        const uPort = Number(u.port || (u.protocol === 'wss:' ? 443 : 9446))
        own = local.has(host) && uPort === port
      } catch {
        own = false
      }
    }
    if (!own || !lanSelfClient || !primary) return
    ownHubPrimaryRef.current = true
    signalingRef.current = lanSelfClient
    primary.disconnect()
    const sync = (connected: boolean, ips: string[]) => {
      signalingConnectedRef.current = connected
      setSignalingConnected(connected)
      setLanIps((prev) => (prev.length === ips.length && prev.every((v, i) => v === ips[i]) ? prev : ips))
    }
    sync(lanSelfClient.connected, lanSelfClient.lanIps)
    const off = lanSelfClient.onStatusChange((connected, _rtt, ips) => sync(connected, ips))
    return () => {
      off()
      ownHubPrimaryRef.current = false
      if (signalingRef.current === lanSelfClient) signalingRef.current = primary
      // Hand the main signaling back to the socket (the settings effect may already have pointed it elsewhere).
      if (!primary.connected) primary.setUrl(primary.getUrl())
      sync(primary.connected, primary.lanIps)
    }
  }, [lanSelfClient, settings.signalingUrl, lanHostStatus?.running, lanHostStatus?.port, lanHostIpsKey])

  // Register/refresh local peer metadata whenever system info or assist toggle updates
  useEffect(() => {
    const localDev = staticDevices.find((d) => d.isLocal) ?? staticDevices[0]
    const detectedOs: DeviceOS =
      window.easyRemoteNative?.platform === 'win32'
        ? 'windows'
        : window.easyRemoteNative?.platform === 'linux'
          ? 'linux'
          : 'macos'

    const regPayload = {
      clientId,
      codeId: localCodeId,
      ephemeral: Boolean(standaloneDesktop),
      name: localDev?.name || (isElectronRuntime ? 'EasyRemote 桌面宿主' : 'Web 浏览器端'),
      os: localDev?.os || detectedOs,
      runtime: isElectronRuntime ? 'electron' : 'web',
      accountId: settings.account?.loggedIn ? settings.account.accountId : '',
      accountToken: settings.account?.loggedIn ? settings.account.token || '' : '',
      allowSameAccountControl: settings.allowSameAccountControl,
      macAddress: localDev?.macAddress || '',
      specs: localDev?.specs || INITIAL_DEVICES[0].specs,
      monitors: localDev?.monitors || INITIAL_DEVICES[0].monitors,
      allowAssist: localAllowAssist,
      assistCode: localAssistCode,
      capabilities: {
        screenCapture: true,
        inputInjection: isElectronRuntime,
        realFs: isElectronRuntime,
        realTerminal: isElectronRuntime,
        realPortForward: isElectronRuntime,
      },
      abilityMap: localAbilityMap || undefined,
      publicKeyHex: deviceIdentity?.publicKeyHex || undefined,
      fingerprint: deviceIdentity?.fingerprint || undefined,
      workspaceId: workspaceCa?.configured ? workspaceCa.workspaceId : undefined,
      directEndpoints: directEndpoints.length > 0 ? directEndpoints : undefined,
      watchKeys: trustedWatchKeys ? trustedWatchKeys.split(',') : undefined,
    }
    localRegisterPayloadRef.current = regPayload
    primaryClientRef.current?.setRegisterPayload(regPayload as any)
    lanSelfClientRef.current?.setRegisterPayload(regPayload as any)
    peerPoolRef.current?.setRegisterPayload(regPayload as any)
    if (isElectronRuntime) {
      window.easyRemoteNative?.lanUpdateMetadata?.({
        deviceName: regPayload.name,
        accountId: regPayload.accountId,
        workspaceId: regPayload.workspaceId || '',
      }).catch(() => {})
    }
  }, [
    clientId,
    deviceIdentity?.fingerprint,
    deviceIdentity?.publicKeyHex,
    directEndpoints,
    isElectronRuntime,
    localAbilityMap,
    localAllowAssist,
    localAssistCode,
    localCodeId,
    settings.account?.accountId,
    settings.account?.token,
    settings.account?.loggedIn,
    settings.allowSameAccountControl,
    staticDevices,
    trustedWatchKeys,
    workspaceCa?.configured,
    workspaceCa?.workspaceId,
  ])

  // Merge all 4 discovery sources (Primary signaling livePeers + LAN AirDrop + Tailscale + Ed25519 trusted/CA)
  const devices = useMemo<Device[]>(() => {
    const localAccountId = settings.account?.loggedIn ? settings.account.accountId : ''
    const localWorkspaceId = workspaceCa?.configured ? workspaceCa.workspaceId : ''
    const selfPubLower = String(deviceIdentity?.publicKeyHex || '').trim().toLowerCase()
    const selfFp = String(deviceIdentity?.fingerprint || '').trim()
    const primaryUrlStr = String(settings.signalingUrl || '')
    const isPrimaryLan = /^wss?:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(
      primaryUrlStr
    )
    const revokedSet = new Set<string>(
      Array.isArray(workspaceCa?.crl?.payload?.revokedPublicKeys)
        ? workspaceCa.crl.payload.revokedPublicKeys.map((k: string) => String(k || '').toLowerCase())
        : []
    )
    const trustedByPub = new Map<string, TrustedPeerRecord>()
    for (const t of trustedPeers) {
      if (t?.publicKeyHex) trustedByPub.set(t.publicKeyHex.toLowerCase(), t)
    }
    const endpointsByPub = new Map<string, KnownPeerEndpointRecord>()
    for (const r of knownPeerEndpoints) {
      if (r?.publicKeyHex) endpointsByPub.set(r.publicKeyHex.toLowerCase(), r)
    }
    const poolHostByWsUrl = new Map<string, PeerPoolEntrySummary>()
    for (const entry of peerPoolEntries) {
      if (entry.wsUrl) poolHostByWsUrl.set(normalizeDirectWsUrl(entry.wsUrl), entry)
    }
    // A LAN endpoint we are connected to tells us its own status (P5): who controls it and since when.
    const applyEndpointStatus = (d: Device, poolInfo?: PeerPoolEntrySummary) => {
      if (!poolInfo?.connected || !poolInfo.hostStatus) return
      if (poolInfo.hostStatus === 'controlled') {
        d.status = 'controlled'
        d.controlledBy = poolInfo.hostControlledBy
        d.controlledByClientId = poolInfo.hostControlledByClientId
        d.controlledSince = poolInfo.hostControlledSince
      } else if (d.status === 'controlled' && !d.isLivePeer) {
        d.status = 'online'
        d.controlledBy = undefined
        d.controlledByClientId = undefined
        d.controlledSince = undefined
      }
    }

    const mergedDevices: Device[] = livePeers
      .filter((p) => {
        if (!p || p.clientId === clientId) return false
        const pk = String(p.publicKeyHex || '').toLowerCase()
        if (pk && selfPubLower && pk === selfPubLower) return false
        if (pk && revokedSet.has(pk)) return false
        const sameAcc = Boolean(localAccountId && p.accountId === localAccountId)
        const sameWs = Boolean(localWorkspaceId && p.workspaceId === localWorkspaceId)
        const trustedPair = Boolean(pk && trustedByPub.has(pk))
        return sameAcc || sameWs || trustedPair || isPrimaryLan
      })
      .map((p) => {
        const pk = String(p.publicKeyHex || '').toLowerCase()
        const isTrusted = Boolean(pk && trustedByPub.has(pk))
        const firstEp =
          Array.isArray(p.directEndpoints) && p.directEndpoints.length > 0
            ? String(p.directEndpoints[0]?.wsUrl || '')
            : undefined
        return {
          id: `live-${p.clientId}`,
          clientId: p.clientId,
          isLivePeer: true,
          accountId: p.accountId,
          isSameAccount: Boolean(localAccountId && p.accountId === localAccountId),
          allowSameAccountControl: p.allowSameAccountControl !== false,
          macAddress: p.macAddress || undefined,
          publicKeyHex: p.publicKeyHex || undefined,
          fingerprint: p.fingerprint || undefined,
          workspaceId: p.workspaceId || undefined,
          transportBadge: isPrimaryLan ? ('lan' as const) : ('cloud' as const),
          availableRoutes: [isPrimaryLan ? ('lan' as const) : ('cloud' as const)],
          ...(firstEp ? { directWsUrl: firstEp } : {}),
          ...(isTrusted ? { isTrustedPeer: true, trustSource: '双向永久信任' } : {}),
          runtime: p.runtime,
          capabilities: {
            screenCapture: Boolean(p.capabilities?.screenCapture ?? true),
            inputInjection: Boolean(p.capabilities?.inputInjection),
            realFs: Boolean(p.capabilities?.realFs),
            realTerminal: Boolean(p.capabilities?.realTerminal),
            realPortForward: Boolean(p.capabilities?.realPortForward),
          },
          codeId: p.codeId,
          name: p.name,
          os: p.os || 'macos',
          category: 'mine',
          status: p.status || 'online',
          controlledBy: p.controlledBy || undefined,
          controlledByClientId: p.controlledByClientId || undefined,
          controlledSince: Number(p.controlledSince) > 0 ? Number(p.controlledSince) : undefined,
          wallpaper:
            p.runtime === 'electron'
              ? 'linear-gradient(135deg, #06283D 0%, #0B66DD 52%, #0EFFAF 100%)'
              : 'linear-gradient(135deg, #172554 0%, #3A7BFC 65%, #38BDF8 100%)',
          specs: {
            cpu: p.specs?.cpu || '实时在线节点',
            gpu: p.specs?.gpu || (p.runtime === 'electron' ? '硬件加速采集' : '浏览器媒体采集'),
            memory: p.specs?.memory || '实时状态',
            networkCard: p.specs?.networkCard || 'WebSocket + WebRTC',
            osVersion: p.specs?.osVersion || (p.runtime === 'electron' ? 'Electron Desktop' : 'Web Browser'),
          },
          monitors:
            p.monitors && p.monitors.length > 0
              ? p.monitors
              : [{ id: 'm1', name: '实时捕获屏', resolution: '1920×1080', refreshRate: 60, isPrimary: true }],
          quickApps: [],
          latencyMs: signalingRttMsRef.current || 8,
          ip: p.ip || '127.0.0.1',
        }
      })

    const findMatchingDevice = (hint: {
      publicKeyHex?: string
      fingerprint?: string
      ip?: string
      name?: string
    }) => {
      const pk = String(hint.publicKeyHex || '').trim().toLowerCase()
      const fp = String(hint.fingerprint || '').trim()
      const ip = String(hint.ip || '').trim()
      const nm = String(hint.name || '').trim().toLowerCase()
      return mergedDevices.find(
        (d) =>
          (pk && String(d.publicKeyHex || '').toLowerCase() === pk) ||
          (fp && d.fingerprint === fp) ||
          (ip && d.ip === ip) ||
          (nm && d.name.toLowerCase() === nm)
      )
    }

    const addRoute = (d: Device, r: 'lan' | 'tailscale' | 'cloud') => {
      const cur = Array.isArray(d.availableRoutes) ? d.availableRoutes : []
      if (!cur.includes(r)) d.availableRoutes = [...cur, r]
    }

    // 2. Merge LAN AirDrop Peers (UDP 9447 / LocalLanHost :9446)
    if (isElectronRuntime && settings.lanDiscoveryEnabled !== false) {
      for (const lp of lanPeers) {
        const lpk = String(lp.publicKeyHex || '').toLowerCase()
        if (lpk && revokedSet.has(lpk)) continue
        if (lpk && selfPubLower && lpk === selfPubLower) continue
        if (lp.fingerprint && selfFp && lp.fingerprint === selfFp) continue
        const wsNorm = normalizeDirectWsUrl(lp.wsUrl)
        const poolInfo = poolHostByWsUrl.get(wsNorm)
        const trustedRec = lpk ? trustedByPub.get(lpk) : undefined
        const existing = findMatchingDevice({
          publicKeyHex: lpk,
          fingerprint: lp.fingerprint,
          ip: lp.host,
          name: lp.deviceName || lp.hostname,
        })
        if (existing) {
          addRoute(existing, 'lan')
          existing.isLanDirect = true
          existing.directWsUrl = lp.wsUrl
          existing.transportBadge = 'lan'
          if (lp.rttMs > 0 && (!existing.latencyMs || lp.rttMs < existing.latencyMs)) {
            existing.latencyMs = lp.rttMs
          }
          if (!existing.clientId && poolInfo?.hostClientId) existing.clientId = poolInfo.hostClientId
          applyEndpointStatus(existing, poolInfo)
          if (trustedRec) {
            existing.isTrustedPeer = true
            existing.trustSource = existing.trustSource || '双向永久信任'
          }
          continue
        }
        mergedDevices.push({
          id: `lan-${lp.host}:${lp.port}`,
          clientId: poolInfo?.hostClientId,
          codeId: '',
          name: lp.deviceName || lp.hostname || lp.host,
          os: lp.os || 'macos',
          category: 'mine',
          isLivePeer: false,
          isLanDirect: true,
          allowSameAccountControl: true,
          isSameAccount: Boolean(lp.sameAccountMatch),
          publicKeyHex: lpk || undefined,
          fingerprint: lp.fingerprint || undefined,
          workspaceId: lp.workspaceId || undefined,
          transportBadge: 'lan',
          availableRoutes: ['lan'],
          directWsUrl: lp.wsUrl,
          ...(trustedRec ? { isTrustedPeer: true, trustSource: '隔空双向信任' } : {}),
          runtime: 'electron',
          capabilities: {
            screenCapture: true,
            inputInjection: true,
            realFs: true,
            realTerminal: true,
            realPortForward: true,
          },
          status: 'online',
          wallpaper: 'linear-gradient(135deg, #06283D 0%, #0B66DD 52%, #0EFFAF 100%)',
          specs: {
            cpu: '局域网隔空直连设备',
            gpu: 'UDP 9447 低延迟直连',
            memory: trustedRec ? 'Ed25519 双向免密' : '首次连接需对端确认',
            networkCard: `${lp.host}:${lp.port}`,
            osVersion: lp.os || 'LAN Peer',
          },
          monitors: [{ id: 'm-lan-1', name: '主屏幕 (局域网直连)', resolution: '自动协商', refreshRate: 60, isPrimary: true }],
          quickApps: [],
          latencyMs: lp.rttMs || 1,
          ip: lp.host,
        })
        applyEndpointStatus(mergedDevices[mergedDevices.length - 1], poolInfo)
      }
    }

    // 3. Merge Tailscale Mesh Peers
    if (isElectronRuntime && settings.tailscaleSyncToList !== false && tailscaleStatus?.running) {
      for (const p of tailscaleStatus.peers) {
        if (!p.online) continue
        if (p.ipv4 && p.ipv4 === tailscaleStatus.self?.ipv4) continue
        if (!p.polarisReachable && !p.wsUrl) continue
        const pName = p.polarisName || p.hostName
        const wsNorm = p.wsUrl ? normalizeDirectWsUrl(p.wsUrl) : ''
        const poolInfo = wsNorm ? poolHostByWsUrl.get(wsNorm) : undefined
        const existing = findMatchingDevice({ ip: p.ipv4, name: pName })
        if (existing) {
          addRoute(existing, 'tailscale')
          if (!existing.directWsUrl && p.wsUrl) {
            existing.directWsUrl = p.wsUrl
            existing.transportBadge = existing.transportBadge || 'tailscale'
          }
          if (!existing.clientId && poolInfo?.hostClientId) existing.clientId = poolInfo.hostClientId
          continue
        }
        mergedDevices.push({
          id: `ts-${p.id}`,
          clientId: poolInfo?.hostClientId,
          codeId: '',
          name: pName,
          os: (p.os?.toLowerCase().includes('win') ? 'windows' : p.os?.toLowerCase().includes('linux') ? 'linux' : 'macos') as DeviceOS,
          category: 'mine',
          isLivePeer: false,
          allowSameAccountControl: true,
          transportBadge: 'tailscale',
          availableRoutes: ['tailscale'],
          directWsUrl: p.wsUrl,
          runtime: 'electron',
          capabilities: {
            screenCapture: true,
            inputInjection: true,
            realFs: true,
            realTerminal: true,
            realPortForward: true,
          },
          status: 'online',
          wallpaper: 'linear-gradient(135deg, #0D2F4F 0%, #106EBE 55%, #16A085 100%)',
          specs: {
            cpu: 'Tailscale 组网对端',
            gpu: p.curAddr ? `WireGuard 直连 (${p.curAddr})` : `DERP(${p.relay || 'relay'})`,
            memory: 'P2P 加密直连',
            networkCard: p.dnsName || p.ipv4 || 'Tailnet',
            osVersion: p.os || 'Tailnet Peer',
          },
          monitors: [{ id: 'm-ts-1', name: '主屏幕 (Tailscale)', resolution: '自动协商', refreshRate: 60, isPrimary: true }],
          quickApps: [],
          latencyMs: p.polarisRttMs || (p.curAddr ? 15 : 42),
          ip: p.ipv4 || p.dnsName || '100.64.0.1',
        })
      }
    }

    // 4. Ensure all Ed25519 bidirectional trusted / Root-CA devices remain visible even when offline/cross-network
    const trustedBookDevices: Device[] = []
    if (isElectronRuntime) {
      for (const tp of trustedPeers) {
        // Second-screen receivers (P7, P-256) are listed on the second-screen page, not as devices to control.
        if (tp.alg === 'p256') continue
        const pk = String(tp.publicKeyHex || '').toLowerCase()
        if (!pk || revokedSet.has(pk) || (selfPubLower && pk === selfPubLower)) continue
        const existing = findMatchingDevice({ publicKeyHex: pk, name: tp.name })
        if (existing) {
          existing.isTrustedPeer = true
          existing.trustSource = existing.trustSource || '双向永久信任'
          continue
        }
        const epRec = endpointsByPub.get(pk)
        const cachedWs =
          Array.isArray(epRec?.endpoints) && epRec.endpoints.length > 0
            ? String(epRec.endpoints[0]?.wsUrl || '')
            : undefined
        const poolInfo = cachedWs ? poolHostByWsUrl.get(normalizeDirectWsUrl(cachedWs)) : undefined
        trustedBookDevices.push({
          id: `trusted-${pk.slice(0, 12)}`,
          clientId: poolInfo?.hostClientId || epRec?.clientId || undefined,
          codeId: '',
          name: tp.name || epRec?.name || `信任设备 ${pk.slice(0, 6)}`,
          os: (tp.os === 'windows' || tp.os === 'linux' ? tp.os : 'macos') as DeviceOS,
          category: 'mine',
          isLivePeer: false,
          isTrustedPeer: true,
          trustSource: '已双向信任',
          publicKeyHex: pk,
          fingerprint: epRec?.fingerprint,
          workspaceId: epRec?.workspaceId,
          ...(cachedWs ? { directWsUrl: cachedWs, transportBadge: 'lan' as const } : {}),
          runtime: 'electron',
          status: cachedWs ? 'online' : 'offline',
          wallpaper: 'linear-gradient(135deg, #1E272E 0%, #34495E 60%, #485460 100%)',
          specs: {
            cpu: 'Ed25519 双向永久信任设备',
            gpu: cachedWs ? `记忆端点 ${cachedWs}` : '待上线自动重连',
            memory: '免密直连地址簿',
            networkCard: cachedWs || '-',
            osVersion: tp.os || 'Trusted Peer',
          },
          monitors: [{ id: 'm-trust-1', name: '主显示器', resolution: '自动协商', refreshRate: 60, isPrimary: true }],
          quickApps: [],
          latencyMs: 0,
          ip: (epRec?.endpoints?.[0]?.host as string) || '-',
        })
      }
    }

    const onlineIds = new Set(livePeers.map((p) => p.clientId))
    const offlineHistoryDevices: Device[] = localAccountId
      ? offlineBoundPeers
          .filter((p) => p.clientId !== clientId && !onlineIds.has(p.clientId) && !findMatchingDevice({ publicKeyHex: p.publicKeyHex, ip: p.ip, name: p.name }))
          .map((p) => ({
            id: `offline-${p.clientId}`,
            clientId: p.clientId,
            codeId: p.codeId,
            name: p.name,
            os: p.os || 'macos',
            category: 'mine',
            accountId: localAccountId,
            isSameAccount: true,
            isOfflineHistory: true,
            lastSeenAt: p.lastSeenAt,
            macAddress: p.macAddress || undefined,
            runtime: p.runtime,
            status: p.macAddress ? 'sleeping' : 'offline',
            wallpaper: 'linear-gradient(135deg, #1E272E 0%, #34495E 60%, #485460 100%)',
            specs: {
              cpu: p.specs?.cpu || '离线绑定设备',
              gpu: p.specs?.gpu || '历史硬件记录',
              memory: p.specs?.memory || '-',
              networkCard: p.specs?.networkCard || '-',
              osVersion: p.specs?.osVersion || '离线',
            },
            monitors:
              p.monitors && p.monitors.length > 0
                ? p.monitors
                : [{ id: 'm1', name: '主显示器', resolution: '1920×1080', refreshRate: 60, isPrimary: true }],
            quickApps: [],
            latencyMs: 0,
            ip: p.ip || '-',
          }))
      : []

    return isElectronRuntime
      ? [...mergedDevices, ...trustedBookDevices, ...staticDevices, ...offlineHistoryDevices]
      : [...mergedDevices, ...offlineHistoryDevices]
  }, [
    clientId,
    deviceIdentity?.fingerprint,
    deviceIdentity?.publicKeyHex,
    isElectronRuntime,
    knownPeerEndpoints,
    lanPeers,
    livePeers,
    offlineBoundPeers,
    peerPoolEntries,
    settings.account?.accountId,
    settings.account?.loggedIn,
    settings.lanDiscoveryEnabled,
    settings.signalingUrl,
    settings.tailscaleSyncToList,
    staticDevices,
    tailscaleStatus,
    trustedPeers,
    workspaceCa?.configured,
    workspaceCa?.crl,
    workspaceCa?.workspaceId,
  ])

  useEffect(() => {
    if (standaloneDesktop) return
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          devices: staticDevices,
          selectedDeviceId,
          favorites,
          settings: {
            ...settings,
            clientSecurityLockUnlocked: !settings.clientSecurityLockEnabled,
          },
          portMappings,
        })
      )
    } catch {
      // ignore storage quota errors
    }
  }, [staticDevices, selectedDeviceId, favorites, settings, portMappings, standaloneDesktop])

  const selectedDevice = devices.find((d) => d.id === selectedDeviceId) ?? devices[0]

  useEffect(() => {
    devicesRef.current = devices
  }, [devices])

  const findDevice = useCallback(
    (deviceId: string | null | undefined): Device | undefined => {
      if (!deviceId) return undefined
      const listed = devices.find((d) => d.id === deviceId)
      if (listed) return listed
      if (!openSessions.some((sess) => sess.deviceId === deviceId)) return undefined
      return sessionPeerDevices[deviceId]
    },
    [devices, openSessions, sessionPeerDevices]
  )

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch }
      window.easyRemoteNative?.saveConfig?.(patch).catch(() => {})
      return next
    })
  }, [])

  // P5 (D1): another machine's LAN endpoint is no longer a hub (it would show only that one device). A main
  // signaling left pointing at one moves back to the cloud node, or this device's own hub, once, with a notice.
  // A self-hosted server on the LAN is a real hub and is left alone: only a polaris-local-lan /health counts.
  const peerLanHubCheckedRef = useRef('')
  useEffect(() => {
    if (!configLoaded || !isElectronRuntime || standaloneDesktop || !lanHostStatus?.running) return
    const url = String(settings.signalingUrl || '').trim()
    if (!url || peerLanHubCheckedRef.current === url) return
    let host = ''
    let httpBase = ''
    try {
      const u = new URL(url)
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return
      host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      httpBase = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`
    } catch {
      return
    }
    const local = new Set(['127.0.0.1', 'localhost', '::1', ...(lanHostStatus.lanIps || [])])
    if (local.has(host) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return
    peerLanHubCheckedRef.current = url
    void fetch(`${httpBase}/health`, { signal: AbortSignal.timeout(2000) })
      .then((r) => r.json())
      .then((health) => {
        if (health?.service !== 'polaris-local-lan') return
        if (String(settingsRef.current.signalingUrl || '').trim() !== url) return
        const nodes = settingsRef.current.backboneNodes || []
        const ownUrl = `ws://127.0.0.1:${Number(lanHostStatus.port || 9446)}`
        const cloud = nodes.find(
          (n) =>
            n.id !== 'node-lan' &&
            n.url &&
            !/^wss?:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(n.url)
        )
        updateSettings({
          backboneNodes: nodes.map((n) =>
            n.id === 'node-lan' && String(n.url || '').trim() === url ? { ...n, name: '局域网本地信令节点', url: ownUrl } : n
          ),
          signalingUrl: cloud ? cloud.url : ownUrl,
          activeBackboneNodeId: cloud ? cloud.id : 'node-lan',
        })
        pushToast(
          'warning',
          `局域网设备不再充当多台设备共用的信令中转，主信令已从 ${host} 切回${cloud ? '云端节点' : '本机'}；局域网设备会逐台直连`
        )
      })
      .catch(() => {})
  }, [configLoaded, isElectronRuntime, standaloneDesktop, lanHostStatus?.running, lanHostStatus?.port, lanHostIpsKey, settings.signalingUrl, pushToast, updateSettings])


  const refreshPeerTrustState = useCallback(async () => {
    const bridge = window.easyRemoteNative
    if (!bridge) return
    if (bridge.peerGetIdentity) {
      const idRes = await bridge.peerGetIdentity().catch(() => null)
      if (idRes?.ok) {
        if (idRes.publicKeyHex) {
          setDeviceIdentity({ publicKeyHex: idRes.publicKeyHex, fingerprint: idRes.fingerprint })
        }
        if (Array.isArray(idRes.directEndpoints)) setDirectEndpoints(idRes.directEndpoints)
        if (idRes.workspace) setWorkspaceCa(idRes.workspace)
      }
    }
    if (bridge.peerListTrusted) {
      const trRes = await bridge.peerListTrusted().catch(() => null)
      if (trRes?.ok && Array.isArray(trRes.peers)) setTrustedPeers(trRes.peers)
    }
    if (bridge.peerListEndpoints) {
      const epRes = await bridge.peerListEndpoints().catch(() => null)
      if (epRes?.ok && Array.isArray(epRes.records)) setKnownPeerEndpoints(epRes.records)
    }
  }, [])

  const refreshTailscaleStatus = useCallback(async (opts?: { probePolaris?: boolean }) => {
    const fn = window.easyRemoteNative?.tailscaleGetStatus
    if (!fn) return null
    setTailscaleLoading(true)
    try {
      const res = await fn({
        polarisPort: 9446,
        probePolaris: opts?.probePolaris !== false,
        timeoutMs: 2500,
      })
      if (res?.ok) setTailscaleStatus(res)
      return res || null
    } catch {
      return null
    } finally {
      setTailscaleLoading(false)
    }
  }, [])

  const createWorkspaceCa = useCallback(
    async (workspaceName?: string) => {
      if (!window.easyRemoteNative?.peerCreateWorkspace) {
        return { ok: false, error: '当前环境不支持桌面端根 CA 创建' }
      }
      const res = await window.easyRemoteNative.peerCreateWorkspace({ workspaceName })
      if (res?.ok && res.workspace) {
        setWorkspaceCa(res.workspace)
        pushToast('success', `已创建零服务器设备组「${res.workspace.workspaceName}」`)
        return { ok: true }
      }
      return { ok: false, error: res?.error || '创建设备组失败' }
    },
    [pushToast]
  )

  const issueWorkspaceCert = useCallback(
    async (params: { devicePublicKeyHex: string; deviceName?: string; deviceOs?: string }) => {
      if (!window.easyRemoteNative?.peerIssueCert) {
        return { ok: false, error: '当前环境不支持签发设备证书' }
      }
      return window.easyRemoteNative.peerIssueCert(params)
    },
    []
  )

  const importWorkspaceCert = useCallback(
    async (bundle: string) => {
      if (!window.easyRemoteNative?.peerImportCert) {
        return { ok: false, error: '当前环境不支持导入设备证书' }
      }
      const res = await window.easyRemoteNative.peerImportCert(bundle)
      if (res?.ok && res.workspace) {
        setWorkspaceCa(res.workspace)
        pushToast('success', `已加入设备组「${res.workspace.workspaceName}」`)
        return { ok: true }
      }
      return { ok: false, error: res?.error || '证书校验或导入失败' }
    },
    [pushToast]
  )

  const revokeWorkspaceDevice = useCallback(
    async (publicKeyHex: string) => {
      if (!window.easyRemoteNative?.peerRevokeWorkspaceDevice) {
        return { ok: false, error: '当前环境不支持吊销设备证书' }
      }
      const res = await window.easyRemoteNative.peerRevokeWorkspaceDevice(publicKeyHex)
      if (res?.ok && res.workspace) {
        setWorkspaceCa(res.workspace)
        pushToast('info', '已吊销该设备证书并更新 CRL 吊销表')
        return { ok: true }
      }
      return { ok: false, error: res?.error || '吊销设备失败' }
    },
    [pushToast]
  )

  const revokeTrustedPeer = useCallback(
    async (publicKeyHex: string) => {
      if (!window.easyRemoteNative?.peerRevoke) return
      const res = await window.easyRemoteNative.peerRevoke(publicKeyHex).catch(() => null)
      if (res?.ok && Array.isArray(res.peers)) {
        setTrustedPeers(res.peers)
        pushToast('info', '已取消对该设备的永久免密信任')
      }
    },
    [pushToast]
  )

  const setTrustedPeerPermission = useCallback(
    async (publicKeyHex: string, permission: 'full' | 'view') => {
      if (!window.easyRemoteNative?.peerTrust) return
      const res = await window.easyRemoteNative.peerTrust({ publicKeyHex, permission }).catch(() => null)
      if (res?.ok && Array.isArray(res.peers)) {
        setTrustedPeers(res.peers)
        pushToast('info', permission === 'view' ? '该设备以后连接本机时只能观看' : '该设备以后连接本机时可以完全控制')
      }
    },
    [pushToast]
  )

  const setTvControlGrant = useCallback(
    async (publicKeyHex: string, mode: 'control' | 'view' | null) => {
      const native = window.easyRemoteNative
      if (!native?.lanSetReceiverControl) return
      const res = await native.lanSetReceiverControl(publicKeyHex, mode).catch(() => null)
      if (res && 'peers' in res && Array.isArray(res.peers)) {
        setTrustedPeers(res.peers)
        pushToast(
          'info',
          mode === 'control' ? '这台电视以后可以直接用键盘鼠标控制本机' : mode === 'view' ? '这台电视以后可以观看本机主屏' : '这台电视不能再控制本机'
        )
      } else {
        pushToast('warning', '设置失败：只有已配对的电视可以控制本机')
      }
    },
    [pushToast]
  )

  const respondIncomingRequest = useCallback(
    async (accept: boolean, opts?: { trustPeer?: boolean }) => {
      if (!incomingRequest) return
      const req = incomingRequest
      const client = incomingHostSignalClientRef.current || signalingRef.current
      const hostRtcTarget = incomingHostRtcRef.current || hostRtcRef.current
      if (accept) {
        ensureStunProbedLazily()
        try {
          if (!isElectronRuntime || !screenRecordingGrantedRef.current) {
            await (hostRtcTarget && hostRtcTarget !== hostRtcRef.current
              ? hostRtcTarget.preacquireDisplayStream()
              : hostRtcRef.current?.preacquireDisplayStream())
          }
          if (opts?.trustPeer) {
            const pk = req.fromPublicKeyHex || req.peerAuth?.publicKeyHex
            if (pk && window.easyRemoteNative?.peerTrust) {
              const trRes = await window.easyRemoteNative
                .peerTrust({
                  publicKeyHex: pk,
                  name: req.fromName,
                  os: req.fromOs,
                  // Remembered at the level this session was accepted at, tagged with how trust was first established.
                  permission: req.mode === 'view' ? 'view' : 'full',
                  source: req.reason === 'same_account' ? 'account' : req.reason === 'assist_code' ? 'code' : 'manual',
                })
                .catch(() => null)
              if (trRes?.ok && Array.isArray(trRes.peers)) {
                setTrustedPeers(trRes.peers)
                pushToast('success', `已将「${req.fromName}」加入本地 Ed25519 信任设备`)
              }
            }
          }
          const hostE2e = await hostE2eAccept(req.sessionId, req.fromClientId, req.peerAuth)
          if (!hostE2e.ok) {
            refuseForE2e(client, req.fromClientId, req.sessionId, req.fromName, hostE2e.reason)
            setIncomingRequest(null)
            return
          }
          if (activeHostSessionIdRef.current && activeHostSessionIdRef.current !== req.sessionId) {
            teardownHostSession('takeover_handoff')
          }
          activeHostSessionIdRef.current = req.sessionId
          activeHostPeerIdRef.current = req.fromClientId
          // The user accepted this request as asked: a view request stays view-only on the host.
          grantHostSession(
            req.sessionId,
            req.fromClientId,
            client || null,
            req.fromVerifiedPublicKeyHex,
            effectiveHostPermission(req.mode)
          )
          if (client) activeHostSignalClientRef.current = client
          if (hostRtcTarget) activeHostRtcRef.current = hostRtcTarget
          upsertControlledSession({
            sessionId: req.sessionId,
            fromClientId: req.fromClientId,
            fromName: req.fromName,
            mode: req.mode || 'control',
            sameAccount: Boolean(req.sameAccount),
            startedAt: Date.now(),
            identityLevel: hostE2e.level,
            e2eVerificationCode: hostE2e.verificationCode,
          })
          const idSum = deviceIdentityRef.current
          const localDevSum = devicesRef.current.find((d) => d.isLocal) ?? devicesRef.current[0]
          const hostIdentity = idSum?.publicKeyHex
            ? {
                publicKeyHex: idSum.publicKeyHex,
                fingerprint: idSum.fingerprint || '',
                name: localDevSum?.name || 'Polaris Peer',
                os: localDevSum?.os || 'macos',
                workspaceId: workspaceCaRef.current?.configured ? workspaceCaRef.current.workspaceId || '' : '',
                directEndpoints: directEndpointsRef.current || [],
                trustedByHost: Boolean(opts?.trustPeer),
              }
            : undefined
          client?.send({
            type: 'session:accept',
            grantedMode: hostGrantRef.current?.permission === 'view' ? 'view' : 'control',
            toClientId: req.fromClientId,
            sessionId: req.sessionId,
            ...(hostIdentity ? { hostIdentity } : {}),
            ...(hostE2e.hostAuth ? { hostAuth: hostE2e.hostAuth } : {}),
          })
          pushToast('success', `已同意「${req.fromName}」的远程连接并开始共享屏幕`)
        } catch (err: any) {
          pushToast('warning', `未开始共享屏幕：${err?.message || '已取消授权'}`)
          client?.send({
            type: 'session:reject',
            toClientId: req.fromClientId,
            sessionId: req.sessionId,
            message: '被控端未完成屏幕共享授权',
          })
        }
      } else {
        client?.send({
          type: 'session:reject',
          toClientId: req.fromClientId,
          sessionId: req.sessionId,
          message: `被控端拒绝了来自 ${req.fromName} 的控制请求`,
        })
      }
      setIncomingRequest(null)
    },
    [incomingRequest, isElectronRuntime, pushToast, teardownHostSession, upsertControlledSession]
  )

  const disconnectControlledSession = useCallback(
    (sessionId?: string) => {
      if (sessionId?.startsWith('tv:')) {
        void window.easyRemoteNative?.tvControlStop?.().catch(() => {})
        pushToast('info', '已断开电视的远程控制')
        return
      }
      const list = controlledSessionsRef.current
      const controlled = sessionId
        ? list.find((s) => s.sessionId === sessionId)
        : list[0] || activeControlledSessionRef.current
      if (!controlled) return
      ;(activeHostSignalClientRef.current || signalingRef.current)?.send({
        type: 'session:close',
        toClientId: controlled.fromClientId,
        sessionId: controlled.sessionId,
      })
      teardownHostSession('local_disconnect', { expectedSessionId: controlled.sessionId })
      pushToast('info', `已断开「${controlled.fromName}」的远程控制`)
    },
    [pushToast, teardownHostSession]
  )

  const disconnectAllControlledSessions = useCallback(() => {
    void window.easyRemoteNative?.tvControlStop?.().catch(() => {})
    const list = controlledSessionsRef.current
    if (list.length === 0) return
    for (const s of list) {
      ;(activeHostSignalClientRef.current || signalingRef.current)?.send({
        type: 'session:close',
        toClientId: s.fromClientId,
        sessionId: s.sessionId,
      })
    }
    teardownHostSession('local_disconnect')
    pushToast('info', `已断开全部 ${list.length} 路远程控制`)
  }, [pushToast, teardownHostSession])

  const {
    markAuthExpired,
    markAuthKicked,
    loginAccount,
    logoutAccount,
    kickRemoteDevice,
    removeOfflineBoundDevice,
  } = useAuthController({
    signalingConnected,
    signalingUrl: settings.signalingUrl,
    signalingRef,
    settingsRef,
    updateSettings,
    setOfflineBoundPeers,
    pushToast,
  })
  authFsmHandlersRef.current = { markAuthExpired, markAuthKicked }

  const deviceEnrollment = useDeviceEnrollment({
    enabled: isElectronRuntime,
    signalingConnected,
    signalingRef,
    settingsRef,
    accountLoggedIn: Boolean(settings.account?.loggedIn),
    pushToast,
  })
  deviceEnrollmentStatusRef.current = deviceEnrollment.enrollment.status
  deviceAccountMessageRef.current = deviceEnrollment.handleAccountMessage

  const subscribeRemoteTermOutput = useCallback(
    (cb: (payload: { termId: string; data: string }) => void) => {
      remoteTermListenersRef.current.add(cb)
      return () => {
        remoteTermListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemoteTermExit = useCallback(
    (cb: (payload: { termId: string; code: number }) => void) => {
      remoteTermExitListenersRef.current.add(cb)
      return () => {
        remoteTermExitListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemoteChromeFrame = useCallback(
    (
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
    ) => {
      remoteChromeFrameListenersRef.current.add(cb)
      return () => {
        remoteChromeFrameListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemoteChromeState = useCallback(
    (cb: (payload: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void) => {
      remoteChromeStateListenersRef.current.add(cb)
      return () => {
        remoteChromeStateListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemoteChromeStopped = useCallback(
    (cb: (payload: { reason?: string; code?: number }) => void) => {
      remoteChromeStoppedListenersRef.current.add(cb)
      return () => {
        remoteChromeStoppedListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemotePluginFrame = useCallback(
    (
      cb: (payload: {
        pluginId?: string
        sessionId: string
        targetId?: string
        dataUrl: string
        width: number
        height: number
        frameSeq?: number
        ts?: number
      }) => void
    ) => {
      remotePluginFrameListenersRef.current.add(cb)
      return () => {
        remotePluginFrameListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemotePluginTerminal = useCallback(
    (cb: (payload: { pluginId?: string; sessionId: string; data: string }) => void) => {
      remotePluginTermListenersRef.current.add(cb)
      return () => {
        remotePluginTermListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemotePluginState = useCallback(
    (cb: (payload: { pluginId?: string; sessionId: string; [key: string]: any }) => void) => {
      remotePluginStateListenersRef.current.add(cb)
      return () => {
        remotePluginStateListenersRef.current.delete(cb)
      }
    },
    []
  )

  const subscribeRemotePluginStopped = useCallback(
    (cb: (payload: { pluginId?: string; sessionId: string; reason?: string }) => void) => {
      remotePluginStoppedListenersRef.current.add(cb)
      return () => {
        remotePluginStoppedListenersRef.current.delete(cb)
      }
    },
    []
  )

  const isSelfDeviceTarget = useCallback(
    (target: { isLocal?: boolean; clientId?: string; codeId?: string } | null | undefined) => {
      if (!target) return false
      if (target.isLocal) return true
      if (target.clientId && target.clientId === clientId) return true
      const cleanLocal = String(localCodeId || '').replace(/\s+/g, '')
      const cleanTarget = String(target.codeId || '').replace(/\s+/g, '')
      return Boolean(cleanLocal && cleanTarget && cleanLocal === cleanTarget)
    },
    [clientId, localCodeId]
  )

  const sendControlInput = useCallback((payload: Record<string, unknown>) => {
    rtcRef.current?.sendControl(payload)
  }, [])

  const requestRemoteRpc = useCallback(
    async <T = any,>(toClientId: string, action: string, payload: Record<string, any> = {}): Promise<T> => {
      const rtc = rtcRef.current
      if (rtc && toClientId === activeSessionRef.current?.remoteClientId) {
        const ch = action.startsWith('fs:')
          ? STREAMER_CHANNELS.BINARY
          : action.startsWith('term:')
            ? STREAMER_CHANNELS.TEXT
            : null
        if (ch && rtc.isChannelOpen(ch)) {
          try {
            return await rtc.requestChannelRpc<T>(ch, action, payload)
          } catch {
            // transparent signaling fallback
          }
        }
      }
      const matchedSlot = sessionPoolRef.current.list().find((s) => s.session.remoteClientId === toClientId)
      const pooledClient = peerPoolRef.current?.getClientForRemotePeer(toClientId)
      const sigClient =
        matchedSlot?.runtime.signalClient ||
        (pooledClient?.connected ? pooledClient : null) ||
        signalingRef.current
      if (!sigClient) throw new Error('信令客户端未就绪')
      return sigClient.requestRpc<T>(toClientId, action, payload)
    },
    []
  )

  const requestDeviceRpc = useCallback(
    async <T = any,>(device: Device, action: string, payload: Record<string, any> = {}): Promise<T> => {
      if (device.isLocal) {
        throw new Error('本机设备应直接调用原生桌面 IPC')
      }
      const matchedSlot = sessionPoolRef.current
        .list()
        .find((s) => s.session.deviceId === device.id || (device.clientId && s.session.remoteClientId === device.clientId))
      // NAS P2: a request carrying a password goes only over the session's encrypted P2P data channel, never a hub.
      if (isSecretRpc(action, payload)) {
        const rtc = matchedSlot?.runtime.rtc
        const ch = [STREAMER_CHANNELS.BINARY, STREAMER_CHANNELS.TEXT].find((c) => rtc?.isChannelOpen(c))
        if (!rtc || !ch) throw new Error('NAS 密码只能通过点对点直连发送，请先与该设备建立远程会话')
        if ((matchedSlot?.session.identityLevel || 'unverified') === 'unverified') {
          throw new Error('对方版本较旧，无法验证身份，不能向它发送 NAS 密码；请先把对方升级到最新版')
        }
        return rtc.requestChannelRpc<T>(ch, action, payload)
      }
      if (matchedSlot?.session.remoteClientId) {
        const ch = action.startsWith('fs:')
          ? STREAMER_CHANNELS.BINARY
          : action.startsWith('term:')
            ? STREAMER_CHANNELS.TEXT
            : null
        if (ch && matchedSlot.runtime.rtc.isChannelOpen(ch)) {
          try {
            return await matchedSlot.runtime.rtc.requestChannelRpc<T>(ch, action, payload)
          } catch {
            // fall through to signaling channel
          }
        }
        return matchedSlot.runtime.signalClient.requestRpc<T>(matchedSlot.session.remoteClientId, action, payload)
      }
      const viaSignaling = Boolean(device.clientId && signalingRef.current?.connected)
      if (device.directWsUrl && peerPoolRef.current) {
        // A stale direct URL (an old Tailscale or LAN address) must not hide a device the cloud can still reach.
        let acquired: Awaited<ReturnType<PeerTransportPool['acquire']>> | null = null
        try {
          acquired = await peerPoolRef.current.acquire(device.directWsUrl, {
            timeoutMs: viaSignaling ? 3500 : 6500,
            preferredCodeId: device.codeId,
            preferredPublicKeyHex: device.publicKeyHex,
            selfClientId: clientId,
          })
        } catch (err) {
          if (!viaSignaling) throw err
        }
        const targetCid = device.clientId || acquired?.peer?.clientId
        if (acquired?.client.connected && targetCid) {
          return acquired.client.requestRpc<T>(targetCid, action, payload)
        }
        if (!viaSignaling) throw new Error(`无法通过直连地址接入「${device.name}」`)
      }
      const signaling = signalingRef.current
      if (viaSignaling && signaling && device.clientId) {
        return signaling.requestRpc<T>(device.clientId, action, payload)
      }
      throw new Error('目标设备暂无可用直连或信令路径')
    },
    [clientId]
  )

  const openPluginsForDevice = useCallback((deviceId: string, pluginId?: string) => {
    setPluginTargetDeviceId(deviceId)
    setPreferredPluginId(pluginId || null)
    setActiveTab('plugins')
  }, [])

  const openPluginSession = useCallback(
    (session: PluginSessionView) => {
      const prev = activePluginSessionRef.current
      if (prev && prev.sessionId !== session.sessionId) {
        if (prev.isLocal) {
          window.easyRemoteNative?.pluginSessionStop?.(prev.sessionId).catch(() => {})
        } else if (prev.clientId) {
          requestRemoteRpc(prev.clientId, RPC_ACTIONS.PLUGIN_SESSION_STOP, {
            sessionId: prev.sessionId,
          }).catch(() => {})
        }
      }
      setActivePluginSession(session)
    },
    [requestRemoteRpc]
  )

  const closePluginSession = useCallback(async () => {
    const cur = activePluginSessionRef.current
    setActivePluginSession(null)
    if (!cur) return
    try {
      if (cur.isLocal) {
        await window.easyRemoteNative?.pluginSessionStop?.(cur.sessionId)
      } else if (cur.clientId) {
        await requestRemoteRpc(cur.clientId, RPC_ACTIONS.PLUGIN_SESSION_STOP, {
          sessionId: cur.sessionId,
        })
      }
    } catch {
      // ignore stop errors when closing modal
    }
  }, [requestRemoteRpc])

  const refreshDeviceSnapshot = useCallback(
    async (deviceId: string): Promise<string | null> => {
      const target = devicesRef.current.find((d) => d.id === deviceId)
      if (!target) return null
      if (target.isLocal) {
        try {
          const res = await window.easyRemoteNative?.captureDisplayFrame?.({
            maxEdge: 720,
            quality: 72,
          })
          if (res?.ok && res.dataUrl) {
            setDeviceSnapshots((prev) =>
              prev[target.id] === res.dataUrl ? prev : { ...prev, [target.id]: res.dataUrl! }
            )
            return res.dataUrl
          }
        } catch {
          // ignore local snapshot capture failure
        }
        return null
      }
      if (
        target.isLivePeer &&
        target.clientId &&
        target.status === 'online' &&
        target.isSameAccount &&
        target.allowSameAccountControl !== false
      ) {
        try {
          const res = await requestRemoteRpc<{ ok?: boolean; dataUrl?: string }>(
            target.clientId,
            RPC_ACTIONS.SYSTEM_SNAPSHOT,
            { maxEdge: 640, quality: 68 }
          )
          if (res?.ok && res.dataUrl) {
            setDeviceSnapshots((prev) =>
              prev[target.id] === res.dataUrl ? prev : { ...prev, [target.id]: res.dataUrl! }
            )
            return res.dataUrl
          }
        } catch {
          // graceful fallback to rendered OS snapshot silhouette
        }
      }
      return null
    },
    [requestRemoteRpc]
  )

  const scanDevicePorts = useCallback(
    async (deviceId: string, opts: { forceRefresh?: boolean } = {}) => {
      const target = findDevice(deviceId)
      if (!target) {
        return { ok: false, services: [] as ScannedPortService[], error: 'device_not_found' }
      }
      if (target.isLocal && window.easyRemoteNative?.portScan) {
        return window.easyRemoteNative.portScan(opts)
      }
      if (target.directWsUrl || (target.isLivePeer && target.clientId)) {
        try {
          return await requestDeviceRpc<{
            ok: boolean
            platform?: string
            scannedAt?: number
            cached?: boolean
            services: ScannedPortService[]
            error?: string
          }>(target, 'port:scan', opts)
        } catch (err: any) {
          return {
            ok: false,
            services: [] as ScannedPortService[],
            error: err?.message || '远端端口扫描超时',
          }
        }
      }
      return {
        ok: false,
        services: [] as ScannedPortService[],
        error: '目标设备当前离线或不支持端口扫描',
      }
    },
    [findDevice, requestDeviceRpc]
  )

  const nasRequest = useCallback(
    async <T = any,>(deviceId: string, action: string, payload: Record<string, any> = {}): Promise<T> => {
      const target = findDevice(deviceId)
      if (!target) throw new Error('设备不存在')
      if (target.isLocal) {
        const b = window.easyRemoteNative
        if (!b?.nasStatus) throw new Error('本机版本不支持 NAS 控制')
        const local = { local: true }
        if (action === RPC_ACTIONS.NAS_SUBNETS) return (await b.nasStatus()) as T
        if (action === RPC_ACTIONS.NAS_SCAN_START) return (await b.nasScanStart?.({ subnetId: payload.subnetId }, local)) as T
        if (action === RPC_ACTIONS.NAS_SCAN_STATUS) return (await b.nasScanStatus?.({ scanId: payload.scanId }, local)) as T
        if (action === RPC_ACTIONS.NAS_SCAN_CANCEL) return (await b.nasScanCancel?.()) as T
        if (action === RPC_ACTIONS.NAS_DEEP_START) return (await b.nasDeepStart?.({ ip: payload.ip, brand: payload.brand }, local)) as T
        if (action === RPC_ACTIONS.NAS_DEEP_STATUS) return (await b.nasDeepStatus?.({ jobId: payload.jobId }, local)) as T
        if (action === RPC_ACTIONS.NAS_DEEP_CANCEL) return (await b.nasDeepCancel?.()) as T
        if (action === RPC_ACTIONS.NAS_WAKE) return (await b.nasWake?.({ mac: payload.mac, subnetId: payload.subnetId }, local)) as T
        if (action === RPC_ACTIONS.NAS_LIST_SHARES || action === RPC_ACTIONS.NAS_MOUNT) {
          const fn = action === RPC_ACTIONS.NAS_MOUNT ? b.nasMount : b.nasListShares
          if (!fn) throw new Error('本机版本不支持访问 NAS 文件')
          const opts = { ip: payload.ip, share: payload.share, username: payload.username, password: payload.password }
          return (await fn(opts, local)) as T
        }
        if (action === RPC_ACTIONS.NAS_UNMOUNT) return (await b.nasUnmount?.({ mountId: payload.mountId }, local)) as T
        if (action === RPC_ACTIONS.NAS_MOUNTS) return (await b.nasMounts?.({}, local)) as T
        throw new Error('不支持的操作')
      }
      if (!(target.directWsUrl || (target.isLivePeer && target.clientId))) throw new Error('目标设备当前离线')
      return requestDeviceRpc<T>(target, action, payload)
    },
    [findDevice, requestDeviceRpc]
  )

  const startSession = useCallback(
    (
      device: Device,
      options?: {
        mode?: 'control' | 'view'
        launchAppId?: string
        launchAppName?: string
        isPartnerAssist?: boolean
        signalClient?: SignalingClient
        directWsUrl?: string
      }
    ) => {
      if (isSelfDeviceTarget(device)) {
        pushToast('warning', '当前为本机设备，不支持远程控制自己')
        return
      }
      if (!options?.signalClient && device.directWsUrl && (!device.isLivePeer || !device.clientId)) {
        void connectSmartPeer({
          wsUrl: device.directWsUrl,
          name: device.name,
          publicKeyHex: device.publicKeyHex,
          codeId: device.codeId,
          mode: options?.mode,
        })
        return
      }
      const slotClient = options?.signalClient || signalingRef.current
      if (!device.clientId || !slotClient?.connected) {
        pushToast('warning', '目标设备当前离线或尚未建立直连，无法发起真实远控会话')
        return
      }
      const mode = options?.mode ?? 'control'
      rememberSessionPeer(device)
      const existingSlot = sessionPoolRef.current
        .list()
        .find(
          (s) => s.session.deviceId === device.id || s.session.remoteClientId === device.clientId
        )
      if (existingSlot && existingSlot.session.mode === mode && !options?.launchAppId && !options?.launchAppName) {
        switchActiveSession(existingSlot.sessionId)
        return
      }
      if (existingSlot) {
        teardownControllerSlot(existingSlot.sessionId, {
          sendRemoteClose: true,
          reason: 'restart_same_device',
        })
      }

      const sessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      const config: RemoteSessionConfig = {
        sessionId,
        deviceId: device.id,
        remoteClientId: device.clientId,
        isRealStream: true,
        deviceName: device.name,
        deviceOs: device.os,
        isPartnerAssist: options?.isPartnerAssist,
        mode,
        minimized: false,
        fullscreen: false,
        toolbarExpanded: !detectMobileController(),
        quality: 'hd',
        fps: 60,
        resolutionMode: 'controlled',
        customResolution: device.monitors[0]?.resolution || '',
        colorMode: 'normal',
        hdrEnabled: false,
        mouseMode: 'smart',
        gameMouseMode: false,
        windowMode: 'adaptive',
        touchInputMode: detectMobileController() ? 'pointer' : 'touch',
        touchPointerSpeed: 1.35,
        autoRotateMobileDisplay: true,
        smallWindowOpacity: 88,
        highSpeedTransit: false,
        activeMonitorId: device.monitors[0]?.id ?? 'm1',
        privacyMode: settings.defaultPrivacyMode,
        screensaverPreset: 'preset-brand',
        remoteMute: settings.defaultPrivacyMode !== 'off',
        autoLockOnDisconnect: settings.defaultAutoLock,
        playRemoteAudio: true,
        volume: 75,
        micEnabled: false,
        clipboardSync: true,
        gamepadEnabled: false,
        hideFloatingBallInFullscreen: false,
        toolbarHidden: false,
        showNetworkHud: true,
        gameMouseSpeed: 1,
        customBitrateEnabled: false,
        customBitrateMbps: 16,
        smallWindowTopMost: false,
        launchAppId: options?.launchAppId,
        launchAppName: options?.launchAppName,
        connectedAt: Date.now(),
      }
      const runtime = createControllerSlotRuntime(
        sessionId,
        config,
        slotClient,
        options?.directWsUrl || device.directWsUrl
      )
      runtime.pendingSession = { sessionId, remoteClientId: device.clientId }
      runtime.enterWatchdogTimer = window.setTimeout(() => {
        if (runtime.disposed || !runtime.pendingSession || runtime.pendingSession.sessionId !== sessionId) {
          return
        }
        teardownControllerSlot(sessionId, {
          sendRemoteClose: true,
          reason: 'connect_timeout',
          toastMessage: '连接响应超时，请确认对端在线或重试',
          toastType: 'warning',
        })
      }, 12000)
      const { evicted } = sessionPoolRef.current.open({
        sessionId,
        deviceId: device.id,
        session: config,
        runtime,
      })
      for (const ev of evicted) {
        ev.runtime.disposed = true
        ev.runtime.pendingSession = null
        if (ev.runtime.enterWatchdogTimer !== null) {
          window.clearTimeout(ev.runtime.enterWatchdogTimer)
          ev.runtime.enterWatchdogTimer = null
        }
        for (const t of ev.runtime.keyframeKickTimers) {
          window.clearTimeout(t)
        }
        ev.runtime.keyframeKickTimers = []
        ev.runtime.nativeMediaTransport?.close()
        if (ev.session.remoteClientId) {
          ;(ev.runtime.signalClient || signalingRef.current)?.send({
            type: 'session:close',
            toClientId: ev.session.remoteClientId,
            sessionId: ev.sessionId,
          })
        }
        ev.runtime.rtc.cleanup()
      }
      transitionSessionFsm(REMOTE_SESSION_STATES.REQUESTING, { sessionId, clientId: device.clientId })
      syncActiveSlotToUi()

      const targetCid = device.clientId!
      ensureStunProbedLazily()
      void (async () => {
        let peerAuth: Record<string, any> | undefined
        if (window.easyRemoteNative?.peerSignChallenge) {
          try {
            const signed = await window.easyRemoteNative.peerSignChallenge({
              sessionId,
              fromClientId: clientId,
              targetClientId: targetCid,
              e2e: true,
            })
            if (signed?.ok && signed.signatureHex) {
              peerAuth = {
                publicKeyHex: signed.publicKeyHex,
                fingerprint: signed.fingerprint,
                signatureHex: signed.signatureHex,
                timestampMs: signed.timestampMs,
                deviceCert: signed.deviceCert || null,
                crl: signed.crl || null,
                accountCert: signed.accountCert || null,
                ...(signed.e2e ? { e2e: signed.e2e } : {}),
              }
            }
          } catch {
            // proceed cleanly without peerAuth
          }
        }
        if (runtime.disposed || !sessionPoolRef.current.get(sessionId)) return
        slotClient.send({
          type: 'session:request',
          sessionId,
          targetClientId: targetCid,
          mode,
          requireCode: false,
          ...(peerAuth ? { peerAuth } : {}),
        })
      })()
      if (device.capabilities?.inputInjection) {
        slotClient
          .requestRpc<{ ok?: boolean; modes?: NativeDisplayMode[] }>(
            device.clientId,
            'system:list_display_modes'
          )
          .then((res) => {
            if (res?.modes && res.modes.length > 0) {
              const slotNow = sessionPoolRef.current.get(sessionId)
              if (slotNow) slotNow.runtime.remoteDisplayModes = res.modes
              if (sessionPoolRef.current.activeSessionId === sessionId) {
                setRemoteDisplayModes(res.modes)
              }
            }
          })
          .catch(() => {})
      }

      // Hydrate device_preferences from ~/.easyremote/device_preferences.json
      const prefKey = device.codeId.replace(/\s+/g, '')
      window.easyRemoteNative?.getDevicePrefs?.(prefKey).then((res) => {
        const slotNow = sessionPoolRef.current.get(sessionId)
        if (!slotNow || slotNow.runtime.disposed) return
        if (res?.ok && res.preferences) {
          updateControllerSlotSession(sessionId, res.preferences)
        }
      }).catch(() => {})
    },
    [
      createControllerSlotRuntime,
      isSelfDeviceTarget,
      pushToast,
      settings.defaultAutoLock,
      settings.defaultPrivacyMode,
      switchActiveSession,
      syncActiveSlotToUi,
      teardownControllerSlot,
      transitionSessionFsm,
      updateControllerSlotSession,
    ]
  )

  const connectByAssistCode = useCallback(
    async (
      codeId: string,
      assistCode: string,
      remark?: string,
      signalClientOverride?: SignalingClient,
      directWsUrl?: string
    ) => {
      const targetClient = signalClientOverride || signalingRef.current
      const cleanId = codeId.replace(/\s+/g, '')
      const cleanLocalCode = String(localCodeId || '').replace(/\s+/g, '')
      if (cleanLocalCode && cleanId === cleanLocalCode) {
        pushToast('warning', '不能输入当前本机设备 ID 远程协助自己')
        return false
      }
      const formatted = cleanId.replace(/(\d{3})(?=\d)/g, '$1 ')
      const localAccountId = settingsRef.current.account?.loggedIn
        ? settingsRef.current.account.accountId
        : ''
      if (!targetClient?.connected) {
        pushToast('error', '当前未连接信令服务器，无法发起远程协助')
        return false
      }
      let peerMatch: RemotePeerSummary | undefined = livePeers.find((p) => p.codeId.replace(/\s+/g, '') === cleanId)
      // A scoped (multi-tenant) hub lists only this account's devices; anyone else is looked up by code, and the
      // hub answers only when that device accepts assist and the assist code matches.
      if (!peerMatch?.clientId && targetClient.hubCapabilities?.peerResolve) {
        const resolved = await targetClient.resolvePeerByCode({
          codeId: cleanId,
          ...(assistCode.trim() ? { assistCode: assistCode.trim() } : {}),
        })
        if (!resolved.ok || !resolved.peer?.clientId) {
          if (resolved.code === 'TARGET_UNAVAILABLE' && !assistCode.trim()) {
            pushToast('warning', '远程协助请输入对方显示的 6 位设备验证码')
          } else {
            pushToast('error', resolved.message || `未找到可连接的设备 ${formatted}`)
          }
          return false
        }
        peerMatch = resolved.peer as RemotePeerSummary
      }
      if (!peerMatch || !peerMatch.clientId) {
        pushToast('error', `未在当前信令节点找到在线设备 ${formatted}，请确认对方在线且接入同一信令节点`)
        return false
      }
      if (isSelfDeviceTarget(peerMatch)) {
        pushToast('warning', '不能远程协助当前本机设备')
        return false
      }
      const existingSlot = sessionPoolRef.current
        .list()
        .find((s) => s.session.remoteClientId === peerMatch.clientId)
      if (existingSlot) {
        switchActiveSession(existingSlot.sessionId)
        return true
      }
      const isTrustedOrWorkspace = Boolean(
        (workspaceCa?.configured &&
          peerMatch.workspaceId &&
          peerMatch.workspaceId === workspaceCa.workspaceId) ||
          (peerMatch.publicKeyHex &&
            trustedPeers.some((t) => t.publicKeyHex.toLowerCase() === peerMatch.publicKeyHex?.toLowerCase()))
      )
      const isSameAccount = Boolean(
        localAccountId && peerMatch.accountId && peerMatch.accountId === localAccountId
      )
      const canBypassCode = isSameAccount || isTrustedOrWorkspace
      if (!canBypassCode && !assistCode.trim()) {
        pushToast('warning', '远程协助请输入对方显示的 6 位设备验证码')
        return false
      }
      const sessionId = `assist_${Date.now()}`
      rememberSessionPeer({
        id: `live-${peerMatch.clientId}`,
        clientId: peerMatch.clientId,
        isLivePeer: true,
        ...(directWsUrl ? { directWsUrl } : {}),
        accountId: peerMatch.accountId,
        publicKeyHex: peerMatch.publicKeyHex,
        fingerprint: peerMatch.fingerprint,
        workspaceId: peerMatch.workspaceId,
        codeId: peerMatch.codeId,
        name: remark || peerMatch.name,
        os: peerMatch.os || 'macos',
        category: 'mine',
        runtime: peerMatch.runtime,
        capabilities: peerMatch.capabilities as any,
        status: 'online',
        wallpaper: '',
        specs: peerMatch.specs as any,
        monitors: peerMatch.monitors || [],
        quickApps: [],
        latencyMs: targetClient.rttMs || 0,
        ip: peerMatch.ip || '',
      } as Device)
      const config: RemoteSessionConfig = {
        sessionId,
        deviceId: `live-${peerMatch.clientId}`,
        remoteClientId: peerMatch.clientId,
        isRealStream: true,
        deviceName: remark || peerMatch.name,
        deviceOs: peerMatch.os || 'macos',
        isPartnerAssist: !isSameAccount,
        mode: 'control',
        minimized: false,
        fullscreen: false,
        toolbarExpanded: !detectMobileController(),
        quality: 'hd',
        fps: 60,
        resolutionMode: 'controlled',
        customResolution: peerMatch.monitors?.[0]?.resolution || '',
        colorMode: 'normal',
        hdrEnabled: false,
        mouseMode: 'smart',
        gameMouseMode: false,
        windowMode: 'adaptive',
        touchInputMode: detectMobileController() ? 'pointer' : 'touch',
        touchPointerSpeed: 1.35,
        autoRotateMobileDisplay: true,
        smallWindowOpacity: 88,
        highSpeedTransit: false,
        activeMonitorId: peerMatch.monitors?.[0]?.id ?? 'm1',
        privacyMode: 'off',
        screensaverPreset: 'preset-brand',
        remoteMute: false,
        autoLockOnDisconnect: false,
        playRemoteAudio: true,
        volume: 75,
        micEnabled: false,
        clipboardSync: true,
        gamepadEnabled: false,
        hideFloatingBallInFullscreen: false,
        toolbarHidden: false,
        showNetworkHud: true,
        gameMouseSpeed: 1,
        customBitrateEnabled: false,
        customBitrateMbps: 16,
        smallWindowTopMost: false,
        connectedAt: Date.now(),
      }
      const runtime = createControllerSlotRuntime(sessionId, config, targetClient, directWsUrl)
      runtime.pendingSession = { sessionId, remoteClientId: peerMatch.clientId }
      const { evicted } = sessionPoolRef.current.open({
        sessionId,
        deviceId: config.deviceId,
        session: config,
        runtime,
      })
      for (const ev of evicted) {
        ev.runtime.nativeMediaTransport?.close()
        if (ev.session.remoteClientId) {
          ;(ev.runtime.signalClient || targetClient)?.send({
            type: 'session:close',
            toClientId: ev.session.remoteClientId,
            sessionId: ev.sessionId,
          })
        }
        ev.runtime.rtc.cleanup()
      }
      transitionSessionFsm(REMOTE_SESSION_STATES.REQUESTING, { sessionId, clientId: peerMatch.clientId })
      syncActiveSlotToUi()

      const targetCid = peerMatch.clientId
      void (async () => {
        let peerAuth: Record<string, any> | undefined
        if (window.easyRemoteNative?.peerSignChallenge) {
          try {
            const signed = await window.easyRemoteNative.peerSignChallenge({
              sessionId,
              fromClientId: clientId,
              targetClientId: targetCid,
              e2e: true,
            })
            if (signed?.ok && signed.signatureHex) {
              peerAuth = {
                publicKeyHex: signed.publicKeyHex,
                fingerprint: signed.fingerprint,
                signatureHex: signed.signatureHex,
                timestampMs: signed.timestampMs,
                deviceCert: signed.deviceCert || null,
                crl: signed.crl || null,
                accountCert: signed.accountCert || null,
                ...(signed.e2e ? { e2e: signed.e2e } : {}),
              }
            }
          } catch {
            // proceed cleanly
          }
        }
        targetClient.send({
          type: 'session:request',
          sessionId,
          targetClientId: targetCid,
          targetCodeId: cleanId,
          assistCode: assistCode.trim(),
          mode: 'control',
          requireCode: !canBypassCode,
          ...(peerAuth ? { peerAuth } : {}),
        })
      })()
      setFavorites((prev) =>
        prev.map((f) =>
          f.deviceId.replace(/\s+/g, '') === cleanId
            ? { ...f, os: peerMatch.os || f.os, online: true, lastConnected: '刚刚' }
            : f
        )
      )
      return true
    },
    [
      clientId,
      createControllerSlotRuntime,
      livePeers,
      pushToast,
      switchActiveSession,
      syncActiveSlotToUi,
      transitionSessionFsm,
      trustedPeers,
      workspaceCa?.configured,
      workspaceCa?.workspaceId,
    ]
  )

  const connectDirectUri = useCallback(
    async (raw: string, opts?: { mode?: 'control' | 'view' }): Promise<boolean> => {
      const parsed = parseDirectConnectUri(raw)
      if (!parsed.ok || !parsed.wsUrl) {
        pushToast('error', '无法识别的直连地址，请输入 polaris://...、ws://... 或 IP:9446')
        return false
      }
      const targetWs = normalizeDirectWsUrl(parsed.wsUrl)
      if (!peerPoolRef.current) {
        pushToast('error', '直连传输池尚未就绪，请稍后再试')
        return false
      }
      pushToast('info', `正在建立独立直连通道 ${parsed.host}:${parsed.port || 9446}...`)

      let acquired: Awaited<ReturnType<PeerTransportPool['acquire']>>
      try {
        acquired = await peerPoolRef.current.acquire(targetWs, {
          timeoutMs: 6500,
          preferredCodeId: parsed.codeId,
          preferredPublicKeyHex: parsed.publicKeyHex,
          selfClientId: clientId,
        })
      } catch (err: any) {
        pushToast('error', err?.message || '直连失败')
        return false
      }

      if (!acquired.client.connected) {
        pushToast(
          'error',
          `无法连接直连节点 ${targetWs}，请确认对方 Polaris 正在运行且处于同一局域网 / Tailscale / IPv6 网络`
        )
        return false
      }
      const matchedPeer = acquired.peer
      if (!matchedPeer) {
        pushToast('warning', `已接入直连节点 ${targetWs}，但暂未发现可连接的在线主机`)
        return false
      }
      if (isSelfDeviceTarget(matchedPeer)) {
        pushToast('warning', '不能直接连接当前本机设备')
        return false
      }

      if (parsed.assistCode) {
        return connectByAssistCode(matchedPeer.codeId, parsed.assistCode, parsed.name, acquired.client, acquired.wsUrl)
      }
      const dev: Device = {
        id: `live-${matchedPeer.clientId}`,
        clientId: matchedPeer.clientId,
        isLivePeer: true,
        directWsUrl: acquired.wsUrl,
        accountId: matchedPeer.accountId,
        allowSameAccountControl: matchedPeer.allowSameAccountControl !== false,
        publicKeyHex: matchedPeer.publicKeyHex,
        fingerprint: matchedPeer.fingerprint,
        workspaceId: matchedPeer.workspaceId,
        codeId: matchedPeer.codeId,
        name: parsed.name || matchedPeer.name,
        os: matchedPeer.os || 'macos',
        category: 'mine',
        runtime: matchedPeer.runtime,
        capabilities: matchedPeer.capabilities as any,
        status: matchedPeer.status || 'online',
        wallpaper: '',
        specs: matchedPeer.specs as any,
        monitors: matchedPeer.monitors || [],
        quickApps: [],
        latencyMs: acquired.client.rttMs || 4,
        ip: parsed.host || matchedPeer.ip || '127.0.0.1',
      }
      startSession(dev, {
        mode: opts?.mode || 'control',
        isPartnerAssist: true,
        signalClient: acquired.client,
        directWsUrl: acquired.wsUrl,
      })
      return true
    },
    [clientId, connectByAssistCode, isSelfDeviceTarget, pushToast, startSession]
  )

  const connectSmartPeer = useCallback(
    async (target: {
      publicKeyHex?: string
      directEndpoints?: Array<Record<string, any>>
      wsUrl?: string
      name?: string
      codeId?: string
      mode?: 'control' | 'view'
    }): Promise<boolean> => {
      const cached = target.publicKeyHex
        ? knownPeerEndpoints.find((r) => r.publicKeyHex.toLowerCase() === target.publicKeyHex!.toLowerCase())
        : undefined
      const candidates: Array<Record<string, any> | string> = [
        ...(Array.isArray(target.directEndpoints) ? target.directEndpoints : []),
        ...(cached?.endpoints || []),
        ...(target.wsUrl ? [target.wsUrl] : []),
      ]
      if (candidates.length === 0) {
        pushToast('warning', '该设备暂无可用的直连地址')
        return false
      }
      const probeFn = window.easyRemoteNative?.directProbeEndpoints
      if (probeFn) {
        pushToast('info', `正在探测 ${target.name || '对端设备'} 最优直连路径...`)
        const probeRes = await probeFn(candidates, { timeoutMs: 1400 }).catch(() => null)
        if (probeRes?.fastest?.wsUrl) {
          return connectDirectUri(probeRes.fastest.wsUrl, { mode: target.mode })
        }
        pushToast('error', `未探测到 ${target.name || '对端设备'} 的可达直连节点，请检查 Tailscale / 局域网或改用边缘信令`)
        return false
      }
      const firstWs =
        typeof candidates[0] === 'string'
          ? candidates[0]
          : String((candidates[0] as any)?.wsUrl || '')
      return firstWs ? connectDirectUri(firstWs, { mode: target.mode }) : false
    },
    [connectDirectUri, knownPeerEndpoints, pushToast]
  )

  const connectWorkspaceBlindSignaling = useCallback(
    async (baseUrl: string): Promise<boolean> => {
      if (!workspaceCa?.configured || !workspaceCa.workspaceId) {
        pushToast('error', '请先创建或加入零服务器设备组 (Root CA)')
        return false
      }
      const built = buildWorkspaceRendezvousUrl(baseUrl, workspaceCa.workspaceId)
      if (!built.ok) {
        pushToast('error', built.error || '信令地址格式无效')
        return false
      }
      updateSettings({
        networkMode: 'zero-ca',
        zeroServerWanBridge: 'blind-ws',
        zeroServerBlindUrl: baseUrl.trim(),
        signalingUrl: built.wsUrl,
      })
      pushToast('success', `已接入工作区盲盒信令（房间 ${built.workspaceId}）`)
      return true
    },
    [pushToast, updateSettings, workspaceCa?.configured, workspaceCa?.workspaceId]
  )

  const scanLanPeers = useCallback(
    async (opts?: { silent?: boolean }): Promise<LanDiscoveredPeer[]> => {
      const bridge = window.easyRemoteNative
      if (!bridge?.discoverLanSignaling) return []
      setLanScanning(true)
      try {
        const accId = settingsRef.current.account?.loggedIn ? settingsRef.current.account.accountId : ''
        const res = await bridge.discoverLanSignaling({ accountId: accId, timeoutMs: 1400 })
        const raw = res?.ok && Array.isArray(res.servers) ? res.servers : []
        const list: LanDiscoveredPeer[] = raw
          .filter((s: any) => !s.isLocalHost)
          .map((s: any) => ({
            id: `lan-${s.host}:${s.port}`,
            host: String(s.host || ''),
            port: Number(s.port || 9446),
            wsUrl: String(s.url || `ws://${s.host}:${s.port || 9446}`),
            hostname: String(s.hostname || s.host || ''),
            deviceName: String(s.deviceName || s.hostname || s.host || ''),
            os: (String(s.os || '').toLowerCase().includes('win')
              ? 'windows'
              : String(s.os || '').toLowerCase().includes('linux')
                ? 'linux'
                : 'macos') as DeviceOS,
            rttMs: Math.max(1, Number(s.rttMs || 1)),
            publicKeyHex: s.publicKeyHex || undefined,
            fingerprint: s.fingerprint || undefined,
            workspaceId: s.workspaceId || undefined,
            accountId: s.accountId || undefined,
            sameAccountMatch: Boolean(s.sameAccountMatch),
            isPeerHost: Boolean(s.isPeerHost),
            clients: Number(s.clients || 0),
          }))
        setLanPeers(list)
        if (!opts?.silent) {
          pushToast(
            list.length > 0 ? 'success' : 'info',
            list.length > 0
              ? `隔空雷达发现 ${list.length} 台同局域网 Polaris 设备`
              : '同局域网暂未检测到其他已启动的 Polaris 设备'
          )
        }
        return list
      } finally {
        setLanScanning(false)
      }
    },
    [pushToast]
  )

  const setLanDiscoverable = useCallback(
    async (enabled: boolean) => {
      updateSettings({ allowLanDiscovery: enabled })
      const res = await window.easyRemoteNative?.lanSetDiscoverable?.(enabled).catch(() => null)
      if (res?.ok) setLanHostStatus(res as any)
      pushToast(
        enabled ? 'success' : 'info',
        enabled
          ? '已开启隔空发现：同局域网其他 Polaris 设备可直接扫到本机'
          : '已切换为隐身模式：本机不再回复局域网 UDP 探测包'
      )
    },
    [pushToast, updateSettings]
  )

  const connectLanPeer = useCallback(
    async (peer: LanDiscoveredPeer): Promise<boolean> => {
      if (!peer?.wsUrl) return false
      return connectDirectUri(peer.wsUrl)
    },
    [connectDirectUri]
  )

  const switchNetworkMode = useCallback(
    (mode: NetworkMode, extraPatch: Partial<AppSettings> = {}) => {
      const cur = settingsRef.current
      const curMode = cur.networkMode || 'cloud'
      const preserved: Partial<AppSettings> = {}
      if (curMode === 'cloud' && !String(cur.signalingUrl || '').includes('workspaceId=')) {
        preserved.cloudSignalingUrl = cur.signalingUrl
      } else if (curMode === 'self-hosted') {
        preserved.selfHostedSignalingUrl = cur.signalingUrl
        preserved.selfHostedSignalingToken = cur.signalingToken || cur.selfHostedSignalingToken || ''
      }

      const nextCloudUrl =
        extraPatch.cloudSignalingUrl ||
        cur.cloudSignalingUrl ||
        cur.backboneNodes?.find((n) => n.kind !== 'lan')?.url ||
        DEFAULT_LOCAL_SIGNALING_URL
      const nextSelfUrl = extraPatch.selfHostedSignalingUrl || cur.selfHostedSignalingUrl || cur.signalingUrl
      const nextSelfTok =
        extraPatch.selfHostedSignalingToken !== undefined
          ? extraPatch.selfHostedSignalingToken
          : cur.selfHostedSignalingToken || ''
      const localLoopUrl = `ws://127.0.0.1:${lanHostStatus?.port || 9446}`

      if (mode === 'cloud') {
        const targetNode =
          cur.backboneNodes?.find((n) => n.url === nextCloudUrl) ||
          cur.backboneNodes?.find((n) => n.id === cur.activeBackboneNodeId)
        updateSettings({
          ...preserved,
          ...extraPatch,
          networkMode: 'cloud',
          signalingUrl: nextCloudUrl,
          signalingToken: targetNode?.authToken || '',
          clearSignalingToken: !targetNode?.authToken,
        } as any)
      } else if (mode === 'tailscale') {
        updateSettings({
          ...preserved,
          ...extraPatch,
          networkMode: 'tailscale',
          signalingUrl: tailscaleStatus?.self?.wsUrl || localLoopUrl,
          signalingToken: '',
          clearSignalingToken: true,
        } as any)
      } else if (mode === 'zero-ca') {
        const bridgeMode = extraPatch.zeroServerWanBridge || cur.zeroServerWanBridge || 'tailscale'
        const blindBase = extraPatch.zeroServerBlindUrl !== undefined ? extraPatch.zeroServerBlindUrl : cur.zeroServerBlindUrl || ''
        let wsTarget = localLoopUrl
        if (bridgeMode === 'blind-ws' && blindBase && workspaceCa?.workspaceId) {
          const built = buildWorkspaceRendezvousUrl(blindBase, workspaceCa.workspaceId)
          if (built.ok) wsTarget = built.wsUrl
        }
        updateSettings({
          ...preserved,
          ...extraPatch,
          networkMode: 'zero-ca',
          zeroServerWanBridge: bridgeMode,
          signalingUrl: wsTarget,
          signalingToken: '',
          clearSignalingToken: true,
        } as any)
      } else {
        updateSettings({
          ...preserved,
          ...extraPatch,
          networkMode: 'self-hosted',
          selfHostedSignalingUrl: nextSelfUrl,
          selfHostedSignalingToken: nextSelfTok,
          signalingUrl: nextSelfUrl,
          signalingToken: nextSelfTok,
          clearSignalingToken: !nextSelfTok,
        } as any)
      }
    },
    [lanHostStatus?.port, tailscaleStatus?.self?.wsUrl, updateSettings, workspaceCa?.workspaceId]
  )

  const createLanPairCode = useCallback(async () => {
    const res = await window.easyRemoteNative?.lanCreatePairCode?.().catch(() => null)
    return res || { ok: false, error: '当前仅桌面端支持生成 6 位配对码' }
  }, [])

  const claimLanPairCode = useCallback(
    async (opts: { input?: string; host?: string; port?: number; code?: string }) => {
      const localName = staticDevices.find((d) => d.isLocal)?.name
      const res = await window.easyRemoteNative?.lanClaimPairCode?.({ ...opts, deviceName: localName }).catch(() => null)
      if (!res?.ok) {
        return { ok: false, error: res?.error || '配对失败，请确认两台电脑处于同一局域网并核对配对码' }
      }
      if (Array.isArray(res.peers)) setTrustedPeers(res.peers)
      if (res.workspace) setWorkspaceCa(res.workspace)
      void refreshPeerTrustState()
      pushToast('success', `配对成功！已与「${res.hostName || '主设备'}」完成公钥互信并入网`)
      return res
    },
    [pushToast, refreshPeerTrustState, staticDevices]
  )

  const runFullNetworkDiagnostics = useCallback(async () => {
    if (!window.easyRemoteNative?.networkDiagnose) return null
    return window.easyRemoteNative.networkDiagnose({
      signalingUrl: settingsRef.current.signalingUrl,
      customRelays: settingsRef.current.customRelayServers || [],
    })
  }, [])

  // Listen for incoming 6-digit pairing completions and run one passive LAN peer scan at startup
  useEffect(() => {
    if (!isElectronRuntime || standaloneDesktop) return
    const unsubPair = window.easyRemoteNative?.onLanPairCompleted?.((info) => {
      void refreshPeerTrustState()
      // P7: a second-screen receiver paired (its own toast comes from the second-screen page).
      if ((info as { kind?: string })?.kind === 'second-screen-receiver') return
      pushToast('success', `新设备「${info.deviceName}」已通过配对码自动完成公钥互信入网`)
    })
    const bootScanTimer = window.setTimeout(() => {
      void scanLanPeers({ silent: true })
    }, 1100)
    return () => {
      unsubPair?.()
      window.clearTimeout(bootScanTimer)
    }
  }, [isElectronRuntime, pushToast, refreshPeerTrustState, scanLanPeers, standaloneDesktop])

  const updateSession = useCallback((patch: Partial<RemoteSessionConfig>) => {
    const activeSlot = sessionPoolRef.current.getActive()
    const prev = activeSlot?.session || activeSessionRef.current
    if (!prev) return
    const next = { ...prev, ...patch }
    if ('autoLockOnDisconnect' in patch && prev.remoteClientId) {
      const policyPayload = {
        type: 'SimpleAction.setAutoLock',
        enabled: Boolean(next.autoLockOnDisconnect),
      }
      rtcRef.current?.sendControl(policyPayload)
      signalingRef.current?.send({
        type: 'channel:event',
        toClientId: prev.remoteClientId,
        payload: policyPayload,
      })
    }
    if (
      ('mouseMode' in patch || 'gameMouseMode' in patch || 'mode' in patch) &&
      prev.remoteClientId
    ) {
      const prevCursor = shouldCaptureHostCursor(prev)
      const nextCursor = shouldCaptureHostCursor(next)
      if (prevCursor !== nextCursor) {
        rtcRef.current?.sendControl({
          type: 'SimpleAction.setHostCursorCapture',
          showsCursor: nextCursor,
        })
        if (prev.nativeEngineEnabled) {
          signalingRef.current
            ?.requestRpc(prev.remoteClientId, 'system:reconfigure_native_media', {
              showsCursor: nextCursor,
            })
            .catch(() => {})
        }
      }
    }
    const prefPatch: Record<string, any> = {}
    for (const k of [
      'quality',
      'fps',
      'resolutionMode',
      'customResolution',
      'colorMode',
      'hdrEnabled',
      'mouseMode',
      'highSpeedTransit',
      'privacyMode',
      'remoteMute',
      'autoLockOnDisconnect',
      'touchInputMode',
      'touchPointerSpeed',
    ] as const) {
      if (k in patch) prefPatch[k] = next[k]
    }
    if (Object.keys(prefPatch).length > 0 && window.easyRemoteNative?.setDevicePrefs) {
      const cleanKey = prev.deviceId.replace(/^live-/, '')
      window.easyRemoteNative.setDevicePrefs(cleanKey, prefPatch).catch(() => {})
    }
    updateControllerSlotSession(prev.sessionId, next)
  }, [updateControllerSlotSession])

  const switchTransportMode = useCallback(
    (highSpeedTransit: boolean) => {
      if (!highSpeedTransit) closeDirectMediaTransport()
      transitionSessionFsm(
        highSpeedTransit
          ? REMOTE_SESSION_STATES.STREAMING_TURN
          : REMOTE_SESSION_STATES.STREAMING_P2P,
        { manualSwitch: true }
      )
      updateSession({
        highSpeedTransit,
        transportPath: highSpeedTransit ? 'relay-turn' : 'p2p-lan',
      })
      if (highSpeedTransit && activeSession?.remoteClientId) {
        rtcRef.current
          ?.startAsController(activeSession.sessionId, activeSession.remoteClientId, {
            highSpeedTransit: true,
            localAbilityMap: localAbilityMapRef.current || undefined,
          })
          .catch(() => {
            rtcRef.current?.switchToRelay('controller')
          })
        pushToast('success', '正在切换至 TURN 高速中继（60fps H.264，不可达时自动降级 WS TCP）')
      } else if (!highSpeedTransit && activeSession?.remoteClientId) {
        rtcRef.current
          ?.startAsController(activeSession.sessionId, activeSession.remoteClientId, {
            highSpeedTransit: false,
            localAbilityMap: localAbilityMapRef.current || undefined,
          })
          .catch(() => {})
        pushToast('info', '正在切换回纯 P2P 直连模式（零中继流量）...')
      }
    },
    [activeSession?.remoteClientId, activeSession?.sessionId, closeDirectMediaTransport, pushToast, transitionSessionFsm, updateSession]
  )

  const reconnectActiveSession = useCallback(() => {
    const slot = sessionPoolRef.current.getActive()
    const sess = slot?.session
    if (!slot || !sess) return
    const slotClient = slot.runtime.signalClient || signalingRef.current
    const slotDirectWs = slot.runtime.directWsUrl
    if (sess.isRealStream && sess.remoteClientId && slotClient?.connected) {
      const nextSessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      teardownControllerSlot(slot.sessionId, { reason: 'manual_reconnect' })
      const nextConfig: RemoteSessionConfig = { ...sess, sessionId: nextSessionId }
      const nextRuntime = createControllerSlotRuntime(nextSessionId, nextConfig, slotClient, slotDirectWs)
      nextRuntime.pendingSession = {
        sessionId: nextSessionId,
        remoteClientId: sess.remoteClientId,
      }
      sessionPoolRef.current.open({
        sessionId: nextSessionId,
        deviceId: sess.deviceId,
        session: nextConfig,
        runtime: nextRuntime,
      })
      transitionSessionFsm(REMOTE_SESSION_STATES.REQUESTING, { sessionId: nextSessionId })
      syncActiveSlotToUi()
      slotClient.send({
        type: 'session:request',
        sessionId: nextSessionId,
        targetClientId: sess.remoteClientId,
        mode: sess.mode,
        requireCode: Boolean(sess.isPartnerAssist),
      })
      pushToast('info', '正在重新建立加密远控连接...')
    } else {
      pushToast('warning', '当前信令未就绪，请检查网络连接后重试')
    }
  }, [createControllerSlotRuntime, pushToast, syncActiveSlotToUi, teardownControllerSlot, transitionSessionFsm])

  const toggleHostPrivacyScreen = useCallback(
    (mode: RemoteSessionConfig['privacyMode'], screensaverPreset?: string, customWallpaper?: string) => {
      const resolvedWallpaper =
        customWallpaper !== undefined ? customWallpaper : settingsRef.current.customPrivacyWallpaper || ''
      updateSession({ privacyMode: mode, ...(screensaverPreset ? { screensaverPreset } : {}) })
      if (activeSession?.remoteClientId) {
        requestRemoteRpc(activeSession.remoteClientId, 'system:privacy_screen', {
          mode,
          screensaverPreset: screensaverPreset || activeSession.screensaverPreset,
          customWallpaper: resolvedWallpaper,
        }).catch(() => {})
      }
    },
    [activeSession?.remoteClientId, activeSession?.screensaverPreset, requestRemoteRpc, updateSession]
  )

  const toggleHostMute = useCallback(
    (muted: boolean) => {
      updateSession({ remoteMute: muted })
      if (activeSession?.remoteClientId) {
        requestRemoteRpc(activeSession.remoteClientId, 'system:mute', { muted }).catch(() => {})
      }
    },
    [activeSession?.remoteClientId, requestRemoteRpc, updateSession]
  )

  const createRemoteVirtualDisplay = useCallback(
    async (opts: { width?: number; height?: number; refreshRate?: number } = {}) => {
      if (activeSession?.remoteClientId) {
        return requestRemoteRpc(activeSession.remoteClientId, 'system:create_virtual_display', {
          width: opts.width || 1920,
          height: opts.height || 1080,
          refreshRate: opts.refreshRate || 60,
        })
      }
      if (window.easyRemoteNative?.createVirtualDisplay) {
        return window.easyRemoteNative.createVirtualDisplay({
          width: opts.width || 1920,
          height: opts.height || 1080,
          refreshRate: opts.refreshRate || 60,
        })
      }
      return { ok: false, error: '当前环境不支持创建系统虚拟屏' }
    },
    [activeSession?.remoteClientId, requestRemoteRpc]
  )

  const removeRemoteVirtualDisplay = useCallback(
    async (displayId?: number) => {
      if (activeSession?.remoteClientId) {
        return requestRemoteRpc(activeSession.remoteClientId, 'system:remove_virtual_display', {
          displayId,
        })
      }
      if (window.easyRemoteNative?.removeVirtualDisplay) {
        return window.easyRemoteNative.removeVirtualDisplay(displayId)
      }
      return { ok: false }
    },
    [activeSession?.remoteClientId, requestRemoteRpc]
  )

  const sendTransferTaskControl = useCallback((action: 'update' | 'upsert', task: TransferTask) => {
    setTransferTasks((prev) => {
      const exists = prev.some((t) => t.id === task.id)
      if (exists || action === 'update') {
        return prev.map((t) => {
          if (t.id !== task.id) return t
          if (task.status && task.status !== t.status && !canTransitionTransferStatus(t.status, task.status)) {
            return { ...t, ...task, status: t.status }
          }
          return { ...t, ...task }
        })
      }
      return [task, ...prev]
    })
  }, [])

  const toggleNativeMediaEngine = useCallback(
    async (
      enabled: boolean,
      codec: 'h264' | 'hevc' = activeSessionRef.current?.nativeCodec || 'h264',
      opts?: { colorMode?: 'normal' | 'trueColor'; hdrEnabled?: boolean }
    ) => {
      const sess = activeSessionRef.current
      if (!sess?.remoteClientId) {
        pushToast('warning', '当前会话未连接真实被控端，无法切换原生引擎')
        return
      }
      if (enabled) {
        const resMode = sess.resolutionMode ?? 'controlled'
        const followHost = resMode === 'controlled'
        const phys = getPhysicalCaptureSize(3840, 2160)
        const [wStr, hStr] = (sess.customResolution || '').split(/[×x]/)
        const targetW =
          followHost
            ? undefined
            : resMode === 'controller'
              ? phys.width
              : Number(wStr) || undefined
        const targetH =
          followHost
            ? undefined
            : resMode === 'controller'
              ? phys.height
              : Number(hStr) || undefined
        const targetMbps =
          sess.customBitrateMbps ||
          (sess.quality === 'original' ? 50 : sess.quality === 'speed' ? 4 : 16)
        const colorMode = opts?.colorMode ?? sess.colorMode
        const hdr = opts?.hdrEnabled ?? sess.hdrEnabled
        const direct = openDirectMediaTransport(sess.sessionId, sess.highSpeedTransit)
        const res = await requestRemoteRpc<{ ok?: boolean; error?: string }>(
          sess.remoteClientId,
          'system:start_native_media',
          {
            codec: hdr || colorMode === 'trueColor' ? 'hevc' : codec,
            fps: sess.fps || 60,
            followHost,
            width: targetW,
            height: targetH,
            bitrate: Math.round(targetMbps * 1_000_000),
            colorMode,
            hdr,
            showsCursor: shouldCaptureHostCursor(sess),
            directMediaWsUrl: direct?.hostWsUrl,
            ...(direct?.encrypted ? { e2eTunnelId: direct.mediaTunnelId } : {}),
          }
        )
        if (res?.ok) {
          updateSession({
            nativeEngineEnabled: true,
            nativeCodec: hdr || colorMode === 'trueColor' ? 'hevc' : codec,
            nativeDirectMedia: Boolean(direct?.hostWsUrl),
            ...(direct?.hostWsUrl ? { tunnelEncrypted: direct.encrypted } : {}),
          })
          pushToast(
            'success',
            `已启用被控端原生引擎 (${hdr ? 'HEVC 10-bit HDR' : colorMode === 'trueColor' ? 'HEVC 4:4:4 真彩' : codec.toUpperCase()}${direct?.hostWsUrl ? ' · 二进制中转' : ''})`
          )
        } else {
          closeDirectMediaTransport()
          pushToast('error', `原生引擎启动失败：${res?.error || '未知错误'}`)
        }
      } else {
        closeDirectMediaTransport()
        await requestRemoteRpc(sess.remoteClientId, 'system:stop_native_media', {}).catch(() => {})
        updateSession({
          nativeEngineEnabled: false,
          nativeDirectMedia: false,
          transportPath: rtcRef.current?.getTransportPath() || sess.transportPath,
        })
        pushToast('info', '已切回标准 WebRTC 流媒体通道')
      }
    },
    [closeDirectMediaTransport, openDirectMediaTransport, pushToast, requestRemoteRpc, updateSession]
  )

  const toggleControllerMic = useCallback(
    async (enabled: boolean) => {
      updateSession({ micEnabled: enabled })
      if (enabled) {
        try {
          await rtcRef.current?.startControllerMicCapture()
          pushToast('success', '已开启远程语音麦克风，语音将实时传送至被控端')
        } catch (err: any) {
          updateSession({ micEnabled: false })
          pushToast('error', `无法开启麦克风：${err?.message || '缺少麦克风权限'}`)
        }
      } else {
        rtcRef.current?.stopControllerMicCapture()
        pushToast('info', '已关闭远程语音麦克风')
      }
    },
    [pushToast, updateSession]
  )

  const reconfigureRemoteStream = useCallback(
    async (opts: {
      width?: number
      height?: number
      fps?: number
      maxBitrateMbps?: number
      quality?: VideoQuality
      followHost?: boolean
      switchHostDisplay?: boolean
      useMobileVirtualDisplay?: boolean
      hiDPI?: boolean
    }) => {
      if (activeSession?.remoteClientId) {
        let effectiveOpts = { ...opts }
        const mobileController = detectMobileController()
        const wantsMobileAdapt =
          Boolean(opts.useMobileVirtualDisplay) ||
          (mobileController &&
            Boolean(opts.switchHostDisplay) &&
            (activeSession.resolutionMode === 'controller' || Boolean(opts.width && opts.height)))

        if (wantsMobileAdapt) {
          const dpr = Math.max(1, Number(window.devicePixelRatio || 1))
          const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
          const cssW = Number(window.visualViewport?.width || window.innerWidth || 1280)
          const cssH = Number(window.visualViewport?.height || window.innerHeight || 720)
          const spec = computeMobileControllerDisplaySpec({
            cssWidth: cssW,
            cssHeight: cssH,
            dpr,
            hiDPI: opts.hiDPI !== false,
            coarsePointer: coarse,
          })

          let createdVirtualId: number | null = null
          if (activeSession.deviceOs === 'macos') {
            if (activeVirtualDisplayIdRef.current !== null) {
              const oldId = activeVirtualDisplayIdRef.current
              activeVirtualDisplayIdRef.current = null
              const curSlot = sessionPoolRef.current.get(activeSession.sessionId)
              if (curSlot) curSlot.runtime.virtualDisplayId = null
              await requestRemoteRpc(activeSession.remoteClientId, 'system:remove_virtual_display', {
                displayId: oldId,
              }).catch(() => {})
            }
            const vd = await requestRemoteRpc<{
              ok?: boolean
              displayId?: number
              pixelWidth?: number
              pixelHeight?: number
            }>(activeSession.remoteClientId, 'system:create_virtual_display', {
              width: spec.logicalWidth,
              height: spec.logicalHeight,
              refreshRate: opts.fps || activeSession.fps || 60,
              hiDPI: spec.hiDPI,
              mirrorHost: true,
            }).catch(() => null)
            if (vd?.ok && vd.displayId) {
              createdVirtualId = vd.displayId
              activeVirtualDisplayIdRef.current = vd.displayId
              const curSlot = sessionPoolRef.current.get(activeSession.sessionId)
              if (curSlot) curSlot.runtime.virtualDisplayId = vd.displayId
              const outW = Number(vd.pixelWidth || spec.pixelWidth)
              const outH = Number(vd.pixelHeight || spec.pixelHeight)
              effectiveOpts = {
                ...effectiveOpts,
                width: outW,
                height: outH,
                switchHostDisplay: false,
                followHost: false,
              }
              updateSession({ customResolution: `${spec.logicalWidth}×${spec.logicalHeight}` })
              pushToast(
                'success',
                `已为移动端创建${spec.orientation === 'portrait' ? '竖屏' : '横屏'}适配虚拟屏 (${spec.logicalWidth}×${spec.logicalHeight}${spec.hiDPI ? ' HiDPI' : ''})`
              )
            }
          }

          if (!createdVirtualId) {
            const matched = pickClosestDisplayMode(remoteDisplayModes, spec.logicalWidth, spec.logicalHeight)
            if (matched) {
              effectiveOpts = {
                ...effectiveOpts,
                width: matched.width,
                height: matched.height,
              }
              updateSession({ customResolution: `${matched.width}×${matched.height}` })
            }
          }
        }

        rtcRef.current?.sendControl({
          type: 'stream:reconfigure',
          ...effectiveOpts,
        })
        if (activeSession.nativeEngineEnabled) {
          const bitrate = effectiveOpts.maxBitrateMbps ? Math.round(effectiveOpts.maxBitrateMbps * 1_000_000) : undefined
          // Live hot bitrate/FPS update without restarting capture session
          if (
            !effectiveOpts.width &&
            !effectiveOpts.height &&
            !effectiveOpts.followHost &&
            !effectiveOpts.switchHostDisplay &&
            (bitrate || effectiveOpts.fps)
          ) {
            const reconf = await requestRemoteRpc<{ ok?: boolean }>(
              activeSession.remoteClientId,
              'system:reconfigure_native_media',
              { bitrate, fps: effectiveOpts.fps }
            ).catch(() => null)
            if (reconf?.ok) {
              pushToast('success', '已实时热更新原生硬编目标码率/帧率')
              return
            }
          }
          const resMode = activeSession.resolutionMode ?? 'controlled'
          const followHost = Boolean(
            effectiveOpts.followHost || (!effectiveOpts.width && !effectiveOpts.height && resMode === 'controlled')
          )
          const phys = getPhysicalCaptureSize(3840, 2160)
          const [wStr, hStr] = (activeSession.customResolution || '').split(/[×x]/)
          const targetW =
            followHost
              ? undefined
              : effectiveOpts.width || (resMode === 'controller' ? phys.width : Number(wStr) || undefined)
          const targetH =
            followHost
              ? undefined
              : effectiveOpts.height || (resMode === 'controller' ? phys.height : Number(hStr) || undefined)
          const targetMbps =
            effectiveOpts.maxBitrateMbps ||
            activeSession.customBitrateMbps ||
            (activeSession.quality === 'original' ? 50 : activeSession.quality === 'speed' ? 4 : 16)
          const direct = openDirectMediaTransport(activeSession.sessionId, activeSession.highSpeedTransit)
          await requestRemoteRpc(activeSession.remoteClientId, 'system:start_native_media', {
            displayId: activeVirtualDisplayIdRef.current || undefined,
            codec: activeSession.hdrEnabled || activeSession.colorMode === 'trueColor' ? 'hevc' : activeSession.nativeCodec || 'h264',
            fps: effectiveOpts.fps || activeSession.fps || 60,
            followHost,
            width: targetW,
            height: targetH,
            bitrate: Math.round(targetMbps * 1_000_000),
            colorMode: activeSession.colorMode || 'normal',
            hdr: Boolean(activeSession.hdrEnabled),
            showsCursor: shouldCaptureHostCursor(activeSession),
            directMediaWsUrl: direct?.hostWsUrl,
            ...(direct?.encrypted ? { e2eTunnelId: direct.mediaTunnelId } : {}),
          })
            .then((nm: any) => {
              if (nm?.ok) {
                updateSession({
                  nativeDirectMedia: Boolean(direct?.hostWsUrl),
                  ...(direct?.hostWsUrl ? { tunnelEncrypted: direct.encrypted } : {}),
                })
              } else {
                closeDirectMediaTransport()
              }
            })
            .catch(() => {
              closeDirectMediaTransport()
            })
        }
        pushToast('info', '已向被控端下发分辨率/画质重配指令')
      }
    },
    [
      activeSession?.colorMode,
      activeSession?.customBitrateMbps,
      activeSession?.customResolution,
      activeSession?.deviceOs,
      activeSession?.fps,
      activeSession?.hdrEnabled,
      activeSession?.highSpeedTransit,
      activeSession?.nativeCodec,
      activeSession?.nativeEngineEnabled,
      activeSession?.remoteClientId,
      activeSession?.resolutionMode,
      activeSession?.sessionId,
      closeDirectMediaTransport,
      openDirectMediaTransport,
      pushToast,
      remoteDisplayModes,
      requestRemoteRpc,
      updateSession,
    ]
  )

  const requestRemoteOpenAccessibility = useCallback(async () => {
      if (activeSession?.remoteClientId) {
        try {
          await requestRemoteRpc(activeSession.remoteClientId, 'system:open_accessibility')
          pushToast('info', '已在被控端弹出辅助功能权限设置，请在被控端勾选 Electron 后立即生效')
        } catch (err: any) {
          pushToast('error', `无法在被控端打开权限设置：${err?.message || '未知错误'}`)
        }
      }
    },
    [activeSession?.remoteClientId, pushToast, requestRemoteRpc]
  )

  const requestRemoteOpenScreenRecording = useCallback(async () => {
    if (activeSession?.remoteClientId) {
      try {
        await requestRemoteRpc(activeSession.remoteClientId, 'system:open_screen_recording')
        pushToast('info', '已在被控端打开「录屏与系统录音」系统设置，勾选后重启被控端即可看到完整桌面')
      } catch (err: any) {
        pushToast('error', `无法在被控端打开录屏设置：${err?.message || '未知错误'}`)
      }
    }
  }, [activeSession?.remoteClientId, pushToast, requestRemoteRpc])

  const closeSessionById = useCallback(
    (targetSessionId: string) => {
      const pool = sessionPoolRef.current
      const targetSlot = pool.get(targetSessionId)
      const devName = targetSlot?.session.deviceName || ''
      const autoLock = Boolean(targetSlot?.session.autoLockOnDisconnect)
      teardownControllerSlot(targetSessionId, {
        sendRemoteClose: true,
        reason: 'user_close',
        toastMessage: devName
          ? autoLock
            ? `已断开「${devName}」，被控端已自动锁屏`
            : `已断开与「${devName}」的远程连接`
          : undefined,
        toastType: 'info',
      })
    },
    [teardownControllerSlot]
  )

  const closeSession = useCallback(() => {
    const sid = sessionPoolRef.current.activeSessionId
    if (!sid) return
    closeSessionById(sid)
  }, [closeSessionById])

  const minimizeSession = useCallback(() => {
    const sid = sessionPoolRef.current.activeSessionId
    if (sid) updateControllerSlotSession(sid, { minimized: true })
  }, [updateControllerSlotSession])

  const restoreSession = useCallback(() => {
    const sid = sessionPoolRef.current.activeSessionId
    if (sid) updateControllerSlotSession(sid, { minimized: false })
  }, [updateControllerSlotSession])

  const renameDevice = useCallback(
    (deviceId: string, newName: string) => {
      const trimmed = newName.trim()
      if (!trimmed) return
      setStaticDevices((prev) => prev.map((d) => (d.id === deviceId ? { ...d, name: trimmed } : d)))
      pushToast('success', '保存更改成功')
    },
    [pushToast]
  )

  const deleteDevice = useCallback(
    async (deviceId: string) => {
      const target = devices.find((d) => d.id === deviceId)
      if (target?.isOfflineHistory && target.clientId && settingsRef.current.account?.accountId) {
        await removeOfflineBoundDevice(target.clientId).catch(() => {})
      }
      setStaticDevices((prev) => {
        const next = prev.filter((d) => d.id !== deviceId)
        if (selectedDeviceId === deviceId && next[0]) {
          setSelectedDeviceId(next[0].id)
        }
        return next
      })
      pushToast('success', '设备记录已删除')
    },
    [devices, pushToast, selectedDeviceId]
  )

  const wakeOnLanDevice = useCallback(
    async (deviceId: string) => {
      if (wakingDeviceIds.includes(deviceId)) return
      const dev = devices.find((d) => d.id === deviceId)
      if (!dev?.macAddress) {
        pushToast('warning', '该离线设备尚未记录网卡 MAC 地址，无法发送 Wake-on-LAN 魔术包')
        return
      }
      setWakingDeviceIds((prev) => [...prev, deviceId])
      pushToast('info', `正在向 ${dev.macAddress} 广播局域网 WOL 唤醒魔术包...`)
      try {
        if (window.easyRemoteNative?.sendWol) {
          await window.easyRemoteNative.sendWol(dev.macAddress, '255.255.255.255')
        }
        const httpBase = signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
        await apiWakeOnLanDevice(
          { baseUrl: httpBase, signalingToken: settingsRef.current.signalingToken },
          { macAddress: dev.macAddress }
        ).catch(() => {})
        pushToast('success', `WOL 魔术包已发送至 ${dev.name}，等待其开机上线...`)
      } catch (err: any) {
        pushToast('error', `唤醒发送失败：${err?.message || '网络错误'}`)
      } finally {
        setTimeout(() => {
          setWakingDeviceIds((prev) => prev.filter((id) => id !== deviceId))
        }, 2200)
      }
    },
    [devices, pushToast, wakingDeviceIds]
  )

  const takeoverDevice = useCallback(
    (deviceId: string) => {
      const liveTarget = devices.find((d) => d.id === deviceId && d.isLivePeer)
      if (liveTarget) {
        pushToast('success', `正在直接全屏接管「${liveTarget.name}」`)
        startSession(liveTarget, { mode: 'control' })
        return
      }
      let taken: Device | undefined
      setStaticDevices((prev) =>
        prev.map((d) => {
          if (d.id === deviceId) {
            taken = { ...d, status: 'online', controlledBy: undefined, controlledSince: undefined }
            return taken
          }
          return d
        })
      )
      pushToast('success', '已成功接管该设备的远程控制权')
      if (taken) {
        startSession(taken, { mode: 'control' })
      }
    },
    [devices, pushToast, startSession]
  )

  const restartOrShutdownDevice = useCallback(
    async (deviceId: string, action: 'restart' | 'shutdown') => {
      const target = devices.find((d) => d.id === deviceId)
      const label = action === 'restart' ? '重启' : '关机'
      if (target?.isLivePeer && target.clientId) {
        try {
          const res = await requestRemoteRpc<{ ok?: boolean; error?: string }>(
            target.clientId,
            'system:power_action',
            { action }
          )
          if (res?.ok) {
            pushToast('success', `已向「${target.name}」下发系统${label}指令`)
          } else {
            pushToast('error', `远端${label}失败：${res?.error || '需要系统管理员授权'}`)
          }
        } catch (err: any) {
          pushToast('error', `远端${label}指令下发失败：${err?.message || '对端不可达'}`)
        }
        return
      }
      pushToast('warning', '仅支持对在线远程主机下发真实电源指令')
    },
    [devices, pushToast, requestRemoteRpc]
  )

  const togglePinQuickApp = useCallback(
    (deviceId: string, appId: string) => {
      let pinnedNow = false
      setStaticDevices((prev) =>
        prev.map((d) => {
          if (d.id !== deviceId) return d
          return {
            ...d,
            quickApps: d.quickApps.map((app) => {
              if (app.id !== appId) return app
              pinnedNow = !app.pinned
              return { ...app, pinned: pinnedNow }
            }),
          }
        })
      )
      pushToast('success', pinnedNow ? '置顶成功' : '取消置顶成功')
    },
    [pushToast]
  )

  const getSignalingHttpUrl = useCallback(() => {
    return signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
  }, [])

  const subscribeNativeMediaPackets = useCallback(
    (cb: (pkt: MediaPacketPayload) => void) => {
      mediaPacketListenersRef.current.add(cb)
      return () => {
        mediaPacketListenersRef.current.delete(cb)
      }
    },
    []
  )

  const sendAnnotationStroke = useCallback(
    (stroke: { color: string; width: number; points: Array<{ nx: number; ny: number }> }) => {
      rtcRef.current?.sendControl({ type: 'SimpleAction.drawOverlay', action: 'stroke', stroke })
    },
    []
  )

  const clearAnnotations = useCallback(() => {
    rtcRef.current?.sendControl({ type: 'SimpleAction.drawOverlay', action: 'clear' })
  }, [])

  const switchRemoteDisplay = useCallback(
    (monitorIndex: number) => {
      rtcRef.current?.sendControl({ type: 'SimpleAction.selectDisplay', displayIndex: monitorIndex })
    },
    []
  )

  const addQuickApp = useCallback(
    (deviceId: string, name: string, category: string) => {
      const palette = ['#3A7BFC', '#0B66DD', '#EA7600', '#07C160', '#5D5FEF']
      const color = palette[Math.floor(Math.random() * palette.length)]
      const newApp = {
        id: `app_${Date.now()}`,
        name: name.trim(),
        category: category.trim() || '常用应用',
        pinned: true,
        color,
        shortLabel: name.trim().slice(0, 2).toUpperCase(),
      }
      setStaticDevices((prev) =>
        prev.map((d) => (d.id === deviceId ? { ...d, quickApps: [...d.quickApps, newApp] } : d))
      )
      pushToast('success', `已添加快速启动应用「${newApp.name}」`)
    },
    [pushToast]
  )

  const addFavorite = useCallback(
    (fav: Omit<FavoriteAssistDevice, 'id' | 'online' | 'os' | 'lastConnected'>) => {
      const formattedId = fav.deviceId.replace(/\s+/g, '').replace(/(\d{3})(?=\d)/g, '$1 ')
      if (favorites.some((f) => f.deviceId.replace(/\s+/g, '') === fav.deviceId.replace(/\s+/g, ''))) {
        pushToast('warning', '该设备已收藏')
        return
      }
      if (devices.some((d) => d.codeId.replace(/\s+/g, '') === fav.deviceId.replace(/\s+/g, ''))) {
        pushToast('error', '不能收藏当前账号下的设备')
        return
      }
      const newFav: FavoriteAssistDevice = {
        id: `fav_${Date.now()}`,
        deviceId: formattedId,
        remark: fav.remark || `伙伴设备 ${formattedId.slice(0, 3)}`,
        savedCode: fav.savedCode,
        online: true,
        os: 'windows',
        lastConnected: '刚刚添加',
      }
      setFavorites((prev) => [newFav, ...prev])
      pushToast('success', '收藏成功')
    },
    [devices, favorites, pushToast]
  )

  const updateFavorite = useCallback(
    (id: string, patch: Partial<FavoriteAssistDevice>) => {
      setFavorites((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)))
      pushToast('success', '保存成功')
    },
    [pushToast]
  )

  const deleteFavorite = useCallback(
    (id: string) => {
      setFavorites((prev) => prev.filter((f) => f.id !== id))
      pushToast('success', '已删除收藏设备')
    },
    [pushToast]
  )

  const refreshLocalAssistCode = useCallback(() => {
    setLocalAssistCode(generateAssistCode())
    pushToast('info', '已刷新本机协助验证码')
  }, [pushToast])

  const {
    attachSecondScreenDisplay,
    detachSecondScreenDisplay,
    startWirelessSecondScreen,
    setSecondScreenScaleMode,
    stopWirelessSecondScreen,
    flipSecondScreenOrientation,
    connectSecondScreen,
    disconnectSecondScreen,
    decideSecondScreenPair,
  } = useSecondScreenController({
    clientId,
    getLanSecondScreenTransport,
    secondScreenClientRef,
    signalingToken: isAuthoritySignalingUrl(settings.signalingUrl, settings) ? settings.signalingToken : '',
    accountToken:
      settings.account?.loggedIn && isAuthoritySignalingUrl(settings.signalingUrl, settings)
        ? settings.account.token || ''
        : '',
    signalingRef,
    settingsRef,
    preferredStunUrlsRef,
    secondScreenRef,
    setSecondScreen,
    secondScreenFallbackRef,
    secondScreenWatchdogRef,
    secondScreenFramesRef,
    secondScreenReconfigBusyRef,
    secondScreenPendingScreenRef,
    secondScreenRtcPeersRef,
    secondScreenRtcStreamRef,
    secondScreenRtcSignalRef,
    stopSecondScreenRtcPeersRef,
    reconfigureSecondScreenRef,
    startSecondScreenFallbackRef,
    setAccessibilityTrusted,
    pushToast,
  })
  attachSecondScreenDisplayRef.current = attachSecondScreenDisplay
  detachSecondScreenDisplayRef.current = detachSecondScreenDisplay

  const enqueueTransfer = useCallback(
    (
      fileName: string,
      direction: 'upload' | 'download',
      sizeBytes: number,
      targetPath: string,
      instantDone = false,
      opts?: { id?: string; isFolder?: boolean; isRealTransfer?: boolean }
    ) => {
      const id = opts?.id || `tx_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`
      const initialStatus: TransferTask['status'] = instantDone ? 'done' : 'running'
      transferControlMapRef.current.set(id, initialStatus)
      const task: TransferTask = {
        id,
        fileName,
        direction,
        sizeBytes,
        progress: instantDone ? 100 : 0,
        speedMBps: 0,
        status: initialStatus,
        targetPath,
        isFolder: opts?.isFolder,
        isRealTransfer: opts?.isRealTransfer,
      }
      setTransferTasks((prev) => [task, ...prev])
      return id
    },
    []
  )

  const updateTransferTask = useCallback((taskId: string, patch: Partial<TransferTask>) => {
    if (patch.status) {
      const cur = transferControlMapRef.current.get(taskId)
      if (!cur || cur === patch.status || canTransitionTransferStatus(cur, patch.status)) {
        transferControlMapRef.current.set(taskId, patch.status)
      }
    }
    setTransferTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t
        if (patch.status && patch.status !== t.status && !canTransitionTransferStatus(t.status, patch.status)) {
          const { status: _ignoredStatus, ...rest } = patch
          return { ...t, ...rest }
        }
        return { ...t, ...patch }
      })
    )
  }, [])

  const pauseTransfer = useCallback((taskId: string) => {
    const cur = transferControlMapRef.current.get(taskId)
    if (!cur || canTransitionTransferStatus(cur, 'paused')) {
      transferControlMapRef.current.set(taskId, 'paused')
    }
    setTransferTasks((prev) =>
      prev.map((t) =>
        t.id === taskId && canTransitionTransferStatus(t.status, 'paused')
          ? { ...t, status: 'paused', speedMBps: 0 }
          : t
      )
    )
  }, [])

  const resumeTransfer = useCallback((taskId: string) => {
    const cur = transferControlMapRef.current.get(taskId)
    if (!cur || canTransitionTransferStatus(cur, 'running')) {
      transferControlMapRef.current.set(taskId, 'running')
    }
    setTransferTasks((prev) =>
      prev.map((t) =>
        t.id === taskId && canTransitionTransferStatus(t.status, 'running')
          ? { ...t, status: 'running' }
          : t
      )
    )
  }, [])

  const cancelTransfer = useCallback((taskId: string) => {
    const cur = transferControlMapRef.current.get(taskId)
    if (!cur || canTransitionTransferStatus(cur, 'cancelled')) {
      transferControlMapRef.current.set(taskId, 'cancelled')
    }
    setTransferTasks((prev) =>
      prev.map((t) =>
        t.id === taskId && canTransitionTransferStatus(t.status, 'cancelled')
          ? { ...t, status: 'cancelled', speedMBps: 0 }
          : t
      )
    )
  }, [])

  const getTransferStatus = useCallback((taskId: string): TransferTask['status'] => {
    return transferControlMapRef.current.get(taskId) || 'running'
  }, [])

  const clearCompletedTransfers = useCallback(() => {
    setTransferTasks((prev) => prev.filter((t) => !TRANSFER_TERMINAL_STATES.has(t.status)))
  }, [])

  const openDesktopInNewWindow = useCallback(
    async (device: Device) => {
      if (isSelfDeviceTarget(device)) {
        pushToast('warning', '当前为本机设备，不支持在独立窗口远程控制自己')
        return
      }
      const sigUrl =
        device.directWsUrl || settings.signalingUrl || signalingRef.current?.getUrl() || 'ws://127.0.0.1:9446'
      if (window.easyRemoteNative?.openDesktopWindow) {
        const res = await window.easyRemoteNative.openDesktopWindow({
          deviceId: device.id,
          clientId: device.clientId,
          name: device.name,
          ip: device.ip,
          os: device.os,
          isLocal: device.isLocal,
          signalUrl: sigUrl,
        })
        pushToast('success', res?.reused ? `已切换到「${device.name}」独立桌面窗口` : `已在独立窗口打开「${device.name}」`)
        return
      }
      const url = new URL(window.location.href)
      url.searchParams.set('window', 'desktop')
      url.searchParams.set('deviceId', device.id)
      if (device.clientId) url.searchParams.set('clientId', device.clientId)
      url.searchParams.set('name', device.name)
      url.searchParams.set('signal', sigUrl)
      window.open(url.toString(), `er_desk_${device.clientId || device.id}`, 'width=1280,height=800')
    },
    [isSelfDeviceTarget, pushToast, settings.signalingUrl]
  )

  const openPipWindow = useCallback(
    async (device: Device, opts?: { aspectRatio?: number }) => {
      if (isSelfDeviceTarget(device)) {
        pushToast('warning', '当前为本机设备，不支持悬浮小窗自控')
        return
      }
      const sigUrl =
        device.directWsUrl || settings.signalingUrl || signalingRef.current?.getUrl() || 'ws://127.0.0.1:9446'
      if (window.easyRemoteNative?.openPipWindow) {
        const res = await window.easyRemoteNative.openPipWindow({
          deviceId: device.id,
          clientId: device.clientId,
          name: device.name,
          ip: device.ip,
          os: device.os,
          isLocal: device.isLocal,
          signalUrl: sigUrl,
          aspectRatio: opts?.aspectRatio,
        })
        pushToast('success', res?.reused ? `已切换到「${device.name}」置顶小窗` : `已弹出「${device.name}」OS 级置顶小窗`)
        return
      }
      const url = new URL(window.location.href)
      url.searchParams.set('window', 'desktop')
      url.searchParams.set('pip', '1')
      url.searchParams.set('deviceId', device.id)
      if (device.clientId) url.searchParams.set('clientId', device.clientId)
      url.searchParams.set('name', device.name)
      url.searchParams.set('signal', sigUrl)
      window.open(url.toString(), `er_pip_${device.clientId || device.id}`, 'width=480,height=300')
    },
    [isSelfDeviceTarget, pushToast, settings.signalingUrl]
  )

  // Standalone pop-out desktop window: auto-connect once signaling lists target peer
  useEffect(() => {
    if (!standaloneDesktop || !signalingConnected || standaloneStartedRef.current) return
    const target = devices.find(
      (d) =>
        (standaloneDesktop.clientId && d.clientId === standaloneDesktop.clientId) ||
        (standaloneDesktop.deviceId && d.id === standaloneDesktop.deviceId) ||
        (standaloneDesktop.isLocal && d.isLocal)
    )
    if (!target) return
    standaloneStartedRef.current = true
    // A local target resolves here too, so startSession shows the "cannot control yourself" message
    // instead of leaving the window waiting.
    startSession(target, { mode: 'control' })
  }, [devices, signalingConnected, standaloneDesktop, startSession])

  const startCdpTunnel = useCallback(
    async (deviceId: string, localPort = 9222, remotePort = 9229) => {
      const targetDev = findDevice(deviceId)
      const targetClientId = targetDev?.clientId
      if (!targetDev || !targetClientId) {
        return { ok: false, error: '目标设备未在线' }
      }
      if (!window.easyRemoteNative?.portStartLocal) {
        return { ok: false, error: '仅桌面端支持本地 TCP CDP 隧道映射' }
      }
      const ruleId = `cdp_${deviceId}`
      try {
        localTunnelRulesRef.current.set(ruleId, {
          targetClientId,
          remoteHost: '127.0.0.1',
          remotePort,
          localPort,
        })
        const res = await window.easyRemoteNative.portStartLocal(ruleId, localPort)
        if (!res?.ok) {
          localTunnelRulesRef.current.delete(ruleId)
          return { ok: false, error: `监听本地端口 ${localPort} 失败` }
        }
        setCdpTunnels((prev) => ({
          ...prev,
          [deviceId]: { ruleId, localPort: res.localPort || localPort, remotePort, targetClientId },
        }))
        return { ok: true, localPort: res.localPort || localPort }
      } catch (err: any) {
        localTunnelRulesRef.current.delete(ruleId)
        return { ok: false, error: err?.message || `本地端口 ${localPort} 已被占用` }
      }
    },
    [findDevice]
  )

  const stopCdpTunnel = useCallback(async (deviceId: string) => {
    const ruleId = `cdp_${deviceId}`
    localTunnelRulesRef.current.delete(ruleId)
    for (const [cid, conn] of localTunnelConnsRef.current.entries()) {
      if (conn.ruleId === ruleId) localTunnelConnsRef.current.delete(cid)
    }
    await window.easyRemoteNative?.portStopLocal(ruleId).catch(() => {})
    setCdpTunnels((prev) => {
      const next = { ...prev }
      delete next[deviceId]
      return next
    })
    return { ok: true }
  }, [])

  const startRuleTunnel = useCallback(
    async (rule: PortMappingRule): Promise<{ ok: boolean; error?: string; code?: string }> => {
      if (isSelfLoopPortTarget(rule.remoteHost || '127.0.0.1', rule.remotePort, settingsRef.current.signalingUrl)) {
        return {
          ok: false,
          code: 'PORT_SELF_LOOP',
          error: '禁止映射 EasyRemote 信令或发现自身端口（自环保护）',
        }
      }
      if (!window.easyRemoteNative?.portStartLocal) {
        return { ok: false, error: '仅桌面端支持本地 TCP 隧道监听' }
      }
      const dev = findDevice(rule.deviceId)
      const targetClientId = rule.targetClientId || dev?.clientId
      if (!targetClientId) {
        return { ok: false, error: '目标设备当前离线，无法建立端口隧道' }
      }
      try {
        localTunnelRulesRef.current.set(rule.id, {
          targetClientId,
          remoteHost: rule.remoteHost || '127.0.0.1',
          remotePort: rule.remotePort,
          localPort: rule.localPort,
        })
        const res = await window.easyRemoteNative.portStartLocal(rule.id, rule.localPort)
        if (!res?.ok) {
          localTunnelRulesRef.current.delete(rule.id)
          return { ok: false, error: `监听本地端口 ${rule.localPort} 失败` }
        }
        return { ok: true }
      } catch (err: any) {
        localTunnelRulesRef.current.delete(rule.id)
        return { ok: false, error: err?.message || `端口 ${rule.localPort} 已被占用` }
      }
    },
    [findDevice, isSelfLoopPortTarget]
  )

  const stopRuleTunnel = useCallback((ruleId: string) => {
    localTunnelRulesRef.current.delete(ruleId)
    for (const [cid, conn] of localTunnelConnsRef.current.entries()) {
      if (conn.ruleId === ruleId) localTunnelConnsRef.current.delete(cid)
    }
    window.easyRemoteNative?.portStopLocal(ruleId).catch(() => {})
  }, [])

  const addPortMapping = useCallback(
    async (
      rule: Omit<PortMappingRule, 'id' | 'bytesTransferred'>
    ): Promise<{ ok: boolean; ruleId?: string; localPort?: number; error?: string; code?: string }> => {
      if (isSelfLoopPortTarget(rule.remoteHost || '127.0.0.1', rule.remotePort, settingsRef.current.signalingUrl)) {
        const msg = '禁止映射 EasyRemote 信令或发现自身端口（自环保护）'
        pushToast('warning', msg)
        return { ok: false, code: 'PORT_SELF_LOOP', error: msg }
      }
      const fullRule: PortMappingRule = {
        ...rule,
        id: `pm_${Date.now()}`,
        bytesTransferred: '0 B',
      }
      if (fullRule.enabled) {
        const res = await startRuleTunnel(fullRule)
        if (!res.ok) {
          fullRule.enabled = false
          fullRule.lastErrorCode = res.code
          fullRule.lastError = res.error
          pushToast('warning', `规则已保存但未启动监听：${res.error}`)
          setPortMappings((prev) => [...prev, fullRule])
          return { ok: false, ruleId: fullRule.id, error: res.error, code: res.code }
        }
        pushToast('success', `已开启真实 TCP 隧道 127.0.0.1:${fullRule.localPort}`)
      } else {
        pushToast('success', '已添加端口映射规则')
      }
      setPortMappings((prev) => [...prev, fullRule])
      return { ok: true, ruleId: fullRule.id, localPort: fullRule.localPort }
    },
    [isSelfLoopPortTarget, pushToast, startRuleTunnel]
  )

  useEffect(() => {
    addPortMappingRef.current = addPortMapping
  }, [addPortMapping])

  const togglePortMapping = useCallback(
    async (id: string) => {
      const target = portMappings.find((r) => r.id === id)
      if (!target) return
      const nextEnabled = !target.enabled
      if (nextEnabled) {
        const res = await startRuleTunnel({ ...target, enabled: true })
        if (!res.ok) {
          pushToast('error', `端口映射开启失败：${res.error}`)
          return
        }
        pushToast('success', `已开启真实 TCP 监听 127.0.0.1:${target.localPort}`)
      } else {
        stopRuleTunnel(id)
        pushToast('info', `已关闭端口映射 127.0.0.1:${target.localPort}`)
      }
      setPortMappings((prev) =>
        prev.map((r) => (r.id === id ? { ...r, enabled: nextEnabled } : r))
      )
    },
    [portMappings, pushToast, startRuleTunnel, stopRuleTunnel]
  )

  const deletePortMapping = useCallback(
    (id: string) => {
      stopRuleTunnel(id)
      setPortMappings((prev) => prev.filter((r) => r.id !== id))
      pushToast('info', '已删除端口映射规则')
    },
    [pushToast, stopRuleTunnel]
  )

  /**
   * NAS control: opens a NAS web admin page. On another device it goes through a port tunnel to the NAS's LAN address
   * (reusing a matching rule when there is one), then the system browser opens the tunnel's local end.
   */
  const openNasAdmin = useCallback(
    async (deviceId: string, nas: { ip: string; port: number; tls: boolean; name: string }) => {
      const bridge = window.easyRemoteNative
      // In an app window (own session, self-signed NAS certificates accepted for local addresses only).
      const open = (url: string) =>
        bridge?.nasOpenWindow ? bridge.nasOpenWindow(url, nas.name) : bridge?.nasOpenUrl ? bridge.nasOpenUrl(url) : null
      if (!bridge?.nasOpenWindow && !bridge?.nasOpenUrl) return { ok: false, error: '当前客户端不支持打开 NAS 管理页' }
      const target = findDevice(deviceId)
      if (!target) return { ok: false, error: '设备不存在' }
      const scheme = nas.tls ? 'https' : 'http'
      if (target.isLocal) return (await open(`${scheme}://${nas.ip}:${nas.port}/`)) || { ok: false }
      let localPort = 0
      const existing = portMappings.find(
        (r) => r.deviceId === deviceId && r.remoteHost === nas.ip && r.remotePort === nas.port
      )
      if (existing) {
        if (!existing.enabled) await togglePortMapping(existing.id)
        localPort = existing.localPort
      } else {
        const used = new Set(portMappings.map((r) => r.localPort))
        let candidate = nas.port + 20000 <= 65000 ? nas.port + 20000 : 40000
        while (used.has(candidate) && candidate < 65000) candidate += 1
        const res = await addPortMapping({
          deviceId,
          name: nas.name,
          protocol: 'TCP',
          localPort: candidate,
          remoteHost: nas.ip,
          remotePort: nas.port,
          enabled: true,
        })
        if (!res.ok) return { ok: false, error: res.error || '端口隧道开启失败' }
        localPort = res.localPort || candidate
      }
      return (await open(`${scheme}://127.0.0.1:${localPort}/`)) || { ok: false }
    },
    [addPortMapping, findDevice, portMappings, togglePortMapping]
  )

  const saveNas = useCallback(
    (entry: Omit<SavedNas, 'id' | 'savedAt'>, opts: { silent?: boolean } = {}) => {
      const list = settingsRef.current.savedNas || []
      const id = `${entry.hostDeviceId}|${entry.mac || entry.ip}`
      const next = [...list.filter((n) => n.id !== id), { ...entry, id, savedAt: Date.now() }]
      updateSettings({ savedNas: next })
      if (!opts.silent) pushToast('success', `已保存「${entry.name}」，关机后也能从这里唤醒`)
    },
    [pushToast, updateSettings]
  )

  const removeSavedNas = useCallback(
    (id: string) => updateSettings({ savedNas: (settingsRef.current.savedNas || []).filter((n) => n.id !== id) }),
    [updateSettings]
  )

  const openSettings = useCallback((cat: SettingCategory = 'general') => {
    setSettingsCategory(cat)
    setSettingsOpen(true)
  }, [])

  const closeSettings = useCallback(() => setSettingsOpen(false), [])

  const reconnectServer = useCallback(() => {
    // Same credential rules as the settings effect: tokens only for the authority hub.
    const authority = isAuthoritySignalingUrl(settings.signalingUrl, settings)
    const hubToken = authority ? settings.signalingToken || '' : ''
    const accountToken = authority && settings.account?.loggedIn ? settings.account.token || '' : ''
    if (ownHubPrimaryRef.current) {
      lanSelfClientRef.current?.connect()
      pushToast('info', '当前信令就是本机局域网 Host，已通过本机通道连接')
      return
    }
    primaryClientRef.current?.disconnect()
    primaryClientRef.current?.setUrl(settings.signalingUrl, hubToken, accountToken)
    pushToast('info', '正在重新连接信令服务器...')
  }, [pushToast, settings])

  // P5 (D1): a LAN device is an endpoint, never a shared hub. "Discovery" refreshes the device list; each device
  // found is dialed directly when used. It never changes the main signaling.
  const discoverLanSignaling = useCallback(
    async (opts?: { autoSwitch?: boolean; silent?: boolean }) => {
      const list = await scanLanPeers({ silent: opts?.silent })
      return { ok: true, servers: list, switched: false }
    },
    [scanLanPeers]
  )

  const lastStunProbeAtRef = useRef(0)

  const probeAndSelectBestStun = useCallback(
    async (silent = true) => {
      const bridge = window.easyRemoteNative
      if (!bridge?.probeStunServers) return null
      try {
        lastStunProbeAtRef.current = Date.now()
        const res = await bridge.probeStunServers()
        if (res?.ok && Array.isArray(res.servers)) {
          setStunProbeResults(res.servers)
          if (Array.isArray(res.recommendedUrls) && res.recommendedUrls.length > 0) {
            preferredStunUrlsRef.current = res.recommendedUrls
            for (const slot of sessionPoolRef.current.list()) {
              slot.runtime.rtc.setPreferredStunServers(res.recommendedUrls)
            }
            hostRtcRef.current?.setPreferredStunServers(res.recommendedUrls)
            if (!silent) {
              const top = res.servers.find((s) => s.selected)
              pushToast(
                'success',
                top
                  ? `STUN 自动择优完成：已启用最快 ${res.recommendedUrls.length} 路（最优 ${top.name} ${top.rttMs}ms）`
                  : `STUN 自动择优完成：已启用最快 ${res.recommendedUrls.length} 路`
              )
            }
          } else if (!silent) {
            pushToast('warning', '当前网络未能连通 STUN 节点，P2P 将回退默认配置')
          }
        }
        return res
      } catch {
        return null
      }
    },
    [pushToast]
  )

  const ensureStunProbedLazily = useCallback(() => {
    if (!window.easyRemoteNative?.probeStunServers) return
    if (Date.now() - lastStunProbeAtRef.current > 30 * 60_000) {
      void probeAndSelectBestStun(true)
    }
  }, [probeAndSelectBestStun])

  return (
    <AppContext.Provider
      value={{
        clientId,
        localCodeId,
        isElectronRuntime,
        accessibilityTrusted,
        screenRecordingGranted,
        refreshPrivacyPermissions,
        signalingConnected,
        signalingAuthRejected,
        signalingRttMs,
        rttHistory,
        lanIps,
        liveMediaStream,
        relayFrame,
        liveStats,
        connectionState,
        reconnectOverlay,
        reconnectActiveSession,
        remoteCursor,
        toggleNativeMediaEngine,
        toggleControllerMic,
        kickRemoteDevice,
        deviceEnrollment: deviceEnrollment.enrollment,
        pendingDeviceApprovals: deviceEnrollment.pendingApprovals,
        accountDeviceKeys: deviceEnrollment.accountDevices,
        enrollDeviceWithPassword: deviceEnrollment.enrollWithPassword,
        retryDeviceEnrollment: deviceEnrollment.retryEnrollment,
        reapplyDeviceEnrollment: deviceEnrollment.reapplyEnrollment,
        approveAccountDevice: deviceEnrollment.approveDevice,
        revokeAccountDevice: deviceEnrollment.revokeDevice,
        dismissPendingDeviceApproval: deviceEnrollment.dismissPendingApproval,
        refreshAccountDeviceKeys: deviceEnrollment.refreshAccountDevices,
        remoteControlUntrusted,
        dismissRemoteUntrusted: () => {
          const slot = sessionPoolRef.current.getActive()
          if (slot) slot.runtime.remoteControlUntrusted = false
          setRemoteControlUntrusted(false)
        },
        remoteCaptureUntrusted,
        dismissRemoteCaptureUntrusted: () => {
          const slot = sessionPoolRef.current.getActive()
          if (slot) slot.runtime.remoteCaptureUntrusted = false
          setRemoteCaptureUntrusted(false)
        },
        remoteDisplayModes,
        reconfigureRemoteStream,
        switchTransportMode,
        toggleHostPrivacyScreen,
        toggleHostMute,
        createRemoteVirtualDisplay,
        removeRemoteVirtualDisplay,
        sendTransferTaskControl,
        subscribeNativeMediaPackets,
        sendAnnotationStroke,
        clearAnnotations,
        switchRemoteDisplay,
        getSignalingHttpUrl,
        requestRemoteOpenAccessibility,
        requestRemoteOpenScreenRecording,
        incomingRequest,
        respondIncomingRequest,
        deviceIdentity,
        directEndpoints,
        workspaceCa,
        trustedPeers,
        refreshPeerTrustState,
        createWorkspaceCa,
        issueWorkspaceCert,
        importWorkspaceCert,
        revokeWorkspaceDevice,
        revokeTrustedPeer,
        setTrustedPeerPermission,
        setTvControlGrant,
        connectDirectUri,
        tailscaleStatus,
        tailscaleLoading,
        refreshTailscaleStatus,
        knownPeerEndpoints,
        connectSmartPeer,
        connectWorkspaceBlindSignaling,
        lanHostStatus,
        lanPeers,
        lanScanning,
        scanLanPeers,
        setLanDiscoverable,
        connectLanPeer,
        switchNetworkMode,
        createLanPairCode,
        claimLanPairCode,
        runFullNetworkDiagnostics,
        activeControlledSession,
        controlledSessions: controlledSessionsView,
        disconnectControlledSession,
        disconnectAllControlledSessions,
        connectStage,
        connectStartedAt,
        markFirstFrameRendered,
        pasteFileTransfer,
        updatePasteFileTransfer,
        dismissPasteFileTransfer,
        loginAccount,
        logoutAccount,
        sendControlInput,
        requestRemoteRpc,
        requestDeviceRpc,
        peerPoolEntries,
        subscribeRemoteTermOutput,
        subscribeRemoteTermExit,
        chromeDeviceId,
        openChrome: setChromeDeviceId,
        closeChrome: () => setChromeDeviceId(null),
        subscribeRemoteChromeFrame,
        subscribeRemoteChromeState,
        subscribeRemoteChromeStopped,
        pluginTargetDeviceId,
        preferredPluginId,
        openPluginsForDevice,
        activePluginSession,
        openPluginSession,
        closePluginSession,
        subscribeRemotePluginFrame,
        subscribeRemotePluginTerminal,
        subscribeRemotePluginState,
        subscribeRemotePluginStopped,
        cdpTunnels,
        startCdpTunnel,
        stopCdpTunnel,
        signalingUrl: settings.signalingUrl || signalingRef.current?.getUrl() || 'ws://127.0.0.1:9446',
        activeTab,
        setActiveTab,
        devices,
        findDevice,
        deviceSnapshots,
        refreshDeviceSnapshot,
        selectedDeviceId,
        setSelectedDeviceId,
        selectedDevice,
        favorites,
        settings,
        updateSettings,
        portMappings,
        secondScreen,
        setSecondScreen,
        connectSecondScreen,
        disconnectSecondScreen,
        decideSecondScreenPair,
        startWirelessSecondScreen,
        stopWirelessSecondScreen,
        flipSecondScreenOrientation,
        setSecondScreenScaleMode,
        activeSession,
        openSessions,
        startSession,
        connectByAssistCode,
        switchActiveSession,
        updateSession,
        closeSession,
        closeSessionById,
        minimizeSession,
        restoreSession,
        renameDevice,
        deleteDevice,
        wakeOnLanDevice,
        wakingDeviceIds,
        takeoverDevice,
        restartOrShutdownDevice,
        togglePinQuickApp,
        addQuickApp,
        addFavorite,
        updateFavorite,
        deleteFavorite,
        localAllowAssist,
        setLocalAllowAssist,
        localAssistCode,
        refreshLocalAssistCode,
        fileTransferDeviceId,
        fileTransferStart,
        openFileTransfer,
        closeFileTransfer: () => setFileTransferDeviceId(null),
        localFiles,
        remoteFiles,
        setLocalFiles,
        setRemoteFiles,
        transferTasks,
        enqueueTransfer,
        updateTransferTask,
        pauseTransfer,
        resumeTransfer,
        cancelTransfer,
        getTransferStatus,
        clearCompletedTransfers,
        openDesktopInNewWindow,
        openPipWindow,
        terminalDeviceId,
        openTerminal: setTerminalDeviceId,
        closeTerminal: () => setTerminalDeviceId(null),
        portMappingDeviceId,
        openPortMapping: setPortMappingDeviceId,
        closePortMapping: () => setPortMappingDeviceId(null),
        nasDeviceId,
        openNas: setNasDeviceId,
        closeNas: () => setNasDeviceId(null),
        nasRequest,
        openNasAdmin,
        saveNas,
        removeSavedNas,
        addPortMapping,
        togglePortMapping,
        deletePortMapping,
        scanDevicePorts,
        settingsOpen,
        settingsCategory,
        openSettings,
        closeSettings,
        serverStatus: signalingConnected ? 'connected' : 'reconnecting',
        reconnectServer,
        discoverLanSignaling,
        stunProbeResults,
        probeAndSelectBestStun,
        toasts,
        pushToast,
        dismissToast,
      }}
    >
      {children}
    </AppContext.Provider>
  )
}

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used inside AppProvider')
  return ctx
}
