export declare const DATA_CHANNELS: {
  readonly CONTROL: 'CONTROL_DATA_CHANNEL'
  readonly BINARY: 'BINARY_DATA_CHANNEL'
  readonly TEXT: 'TEXT_DATA_CHANNEL'
  readonly STREAMER: 'STREAMER_DATA_CHANNEL'
}

export declare const SIMPLE_ACTIONS: {
  readonly RESTART_CAPTURE: 'SimpleAction.restartCapture'
  readonly STOP_CAPTURE: 'SimpleAction.stopCapture'
  readonly PRIVACY_SCREEN: 'SimpleAction.privacyScreen'
  readonly MUTE_AUDIO: 'SimpleAction.muteAudio'
  readonly LOCK_SCREEN: 'SimpleAction.lockScreen'
}

export declare const AUTH_HEADERS: {
  readonly AUTHORIZATION: 'Authorization'
  readonly ACCOUNT_TOKEN: 'X-Account-Token'
}

export declare const API_PATHS: {
  readonly HEALTH: '/health'
  readonly AUTH_LOGIN: '/api/v1/auth/login'
  readonly AUTH_VERIFY: '/api/v1/auth/verify'
  readonly ACCOUNT_KICK: '/api/v1/account/kick'
  readonly ACCOUNT_DEVICE: '/api/v1/account/device'
  readonly AUTH_DEVICE_CA: '/api/v1/auth/device-ca'
  readonly ACCOUNT_DEVICE_KEYS: '/api/v1/account/device-keys'
  readonly ACCOUNT_DEVICE_KEY_ENROLL: '/api/v1/account/device-keys/enroll'
  readonly ACCOUNT_DEVICE_KEY_APPROVE: '/api/v1/account/device-keys/approve'
  readonly ACCOUNT_DEVICE_KEY_REVOKE: '/api/v1/account/device-keys/revoke'
  readonly DEVICE_LIST: '/api/v1/device/list'
  readonly DEVICE_PREFERENCES: '/api/v1/device/preferences'
  readonly DEVICE_WOL: '/api/v1/device/wake_on_lan'
  readonly ICE_CREDENTIALS: '/api/v1/ice/credentials'
  readonly TUNNEL_WS: '/api/v1/tunnel-ws'
  readonly SECOND_SCREEN_HTML: '/second-screen'
  readonly SECOND_SCREEN_MANIFEST: '/second-screen-manifest.json'
  readonly SECOND_SCREEN_SESSION: '/api/v1/second-screen/session'
  readonly SECOND_SCREEN_WS: '/second-screen-ws'
  readonly TV_REMOTE_WS: '/tv-remote-ws'
  readonly SECOND_SCREEN_HOST_WS: '/second-screen-host-ws'
  readonly LOCAL_DEVICES: '/api/v1/local/devices'
  readonly LOCAL_OPEN_WINDOW: '/api/v1/local/open-window'
  readonly LOCAL_TUNNEL: '/api/v1/local/tunnel'
  readonly TOOL_CONFIG: '/api/v1/tool/configures_with_version'
  readonly UPDATE_MANIFEST: '/api/v1/update/manifest'
  readonly ADMIN_UPDATE_PUBLISH: '/api/v1/admin/update/publish'
}

export declare const ERROR_CODES: {
  readonly UNAUTHORIZED: 'UNAUTHORIZED'
  readonly E2E_BINDING_MISMATCH: 'E2E_BINDING_MISMATCH'
  readonly E2E_REQUIRED: 'E2E_REQUIRED'
  readonly FORBIDDEN: 'FORBIDDEN'
  readonly INVALID_PASSWORD: 'INVALID_PASSWORD'
  readonly ACCOUNT_EXISTS: 'ACCOUNT_EXISTS'
  readonly ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND'
  readonly INVALID_ACCOUNT_TOKEN: 'INVALID_ACCOUNT_TOKEN'
  readonly TARGET_OFFLINE: 'TARGET_OFFLINE'
  readonly SAME_ACCOUNT_CONTROL_DISABLED: 'SAME_ACCOUNT_CONTROL_DISABLED'
  readonly ASSIST_DISABLED: 'ASSIST_DISABLED'
  readonly INVALID_CODE: 'INVALID_CODE'
  readonly PORT_SELF_LOOP: 'PORT_SELF_LOOP'
  readonly PORT_REFUSED: 'PORT_REFUSED'
  readonly LOCAL_ACTION_FAILED: 'LOCAL_ACTION_FAILED'
  readonly SELF_CONNECTION_FORBIDDEN: 'SELF_CONNECTION_FORBIDDEN'
  readonly TARGET_UNAVAILABLE: 'TARGET_UNAVAILABLE'
  readonly RATE_LIMITED: 'RATE_LIMITED'
}

export declare const WS_TYPES: Record<string, string>
export declare const RPC_ACTIONS: Record<string, string>

export declare function buildLocalAbilityMap(opts?: {
  isElectron?: boolean
  platform?: string
  allowH265?: boolean
  hasVirtualDisplay?: boolean
  hasTmux?: boolean
}): Record<string, any>

export declare function negotiateSessionCapabilities(
  controllerMap: Record<string, any>,
  controlledMap: Record<string, any>
): Record<string, any>
