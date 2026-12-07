import {
  AppSettings,
  Device,
  FavoriteAssistDevice,
  FileNode,
  PortMappingRule,
} from '../types/remote'
import { DEFAULT_LOCAL_SIGNALING_URL, resolveBackboneNodes } from '../../shared/endpoints.mjs'

export const INITIAL_DEVICES: Device[] = [
  {
    id: 'dev-local-mbp',
    codeId: '',
    name: '本机设备',
    os: 'macos',
    category: 'mine',
    isLocal: true,
    status: 'online',
    wallpaper: 'linear-gradient(135deg, #0E2B68 0%, #275BD6 52%, #18B497 100%)',
    specs: {
      cpu: '检测中...',
      gpu: '检测中...',
      memory: '检测中...',
      networkCard: '检测中...',
      osVersion: '检测中...',
    },
    monitors: [],
    quickApps: [],
    latencyMs: 0,
    ip: '127.0.0.1',
  },
]

export const INITIAL_FAVORITES: FavoriteAssistDevice[] = []

export const INITIAL_PORT_MAPPINGS: PortMappingRule[] = []

export const INITIAL_LOCAL_FILES: FileNode[] = []

export const INITIAL_REMOTE_FILES: FileNode[] = []

const ENV_DEFAULT_SIGNALING = String(import.meta.env.VITE_DEFAULT_SIGNALING_URL || '').trim()

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  account: {
    accountId: '',
    nickname: '',
    email: '',
    phone: '',
    loggedIn: false,
  },
  autoStart: true,
  closeAction: 'hide',
  preventSleep: 'power',
  autoVirtualDisplay: false,
  preferNativeEngine: true,
  fileReceiveDir: '~/Downloads/Polaris',
  dragDropOverlay: true,
  systemShortcutPriority: 'remote',
  controllerOnlyShortcuts: ['Command + Space', 'Command + Q', 'Command + Option + Esc'],
  macToWinMapping: {
    command: 'Ctrl',
    option: 'Alt',
    control: 'Win',
    deleteKey: 'Backspace',
  },
  unlockPrivacyShortcut: 'Command + Shift + P',
  toggleFullscreenShortcut: 'Command + Control + F',
  unlockMouseShortcut: 'Option + Shift + M',
  toggleToolbarShortcut: 'Ctrl + Option + G',
  cycleDisplayShortcut: 'Ctrl + Option + ArrowRight',
  allowSameAccountControl: true,
  clientSecurityLockEnabled: false,
  clientSecurityLockPassword: '',
  clientSecurityLockUnlocked: true,
  defaultPrivacyMode: 'blank',
  defaultAutoLock: true,
  networkMode: 'cloud',
  allowLanDiscovery: true,
  cloudSignalingUrl: ENV_DEFAULT_SIGNALING || DEFAULT_LOCAL_SIGNALING_URL,
  cloudMeshOverlay: true,
  tailscaleSyncToList: true,
  tailscalePriorityMedia: true,
  zeroServerWanBridge: 'tailscale',
  zeroServerBlindUrl: '',
  selfHostedSignalingUrl: '',
  selfHostedSignalingToken: '',
  signalingUrl: ENV_DEFAULT_SIGNALING || DEFAULT_LOCAL_SIGNALING_URL,
  signalingToken: '',
  activeBackboneNodeId:
    ENV_DEFAULT_SIGNALING && !/localhost|127\.0\.0\.1/i.test(ENV_DEFAULT_SIGNALING) ? 'node-aliyun' : 'node-lan',
  backboneNodes: resolveBackboneNodes(import.meta.env),
  customRelayServers: [],
  preferCustomRelayFirst: true,
  proxyMode: 'none',
  proxyHost: '',
  proxyPort: '7890',
  proxyUsername: '',
  proxyPassword: '',
}

export const PRIVACY_SCREENSAVER_PRESETS = [
  { id: 'preset-brand', name: '北极星 Polaris 极简护盾', bg: 'linear-gradient(135deg, #081229 0%, #15316B 50%, #0E58A8 100%)' },
  { id: 'preset-aurora', name: '北极光静谧夜色', bg: 'linear-gradient(135deg, #0B1B2B 0%, #124E5B 55%, #16A085 100%)' },
  { id: 'preset-obsidian', name: '纯黑隐私防窥锁', bg: 'linear-gradient(135deg, #09090B 0%, #18181B 100%)' },
]
