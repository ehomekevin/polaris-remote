export interface IceServerLike {
  urls: string | string[]
  username?: string
  credential?: string
}

export type UdpPolicy = 'normal' | 'zero-udp'
export type DetectedUdpPolicy = UdpPolicy | 'uncertain'
export type UdpPolicyOverride = 'auto' | UdpPolicy
export type MediaRelayPolicy = 'auto' | 'no-relay' | 'force'

export interface MediaPathPlan {
  iceServers: IceServerLike[]
  iceTransportPolicy: 'all' | 'relay'
  /** Only private-IPv4 host candidates in and out (LAN-scoped session). */
  lanHostOnly: boolean
  /** Do not try WebRTC at all: go straight to the WS relay. */
  skipWebRtc: boolean
  /** Session runs over TURN (relay bitrate caps apply). */
  forceRelay: boolean
  /** Degrade to the WS relay if ICE does not connect in time. */
  fallbackToWsRelay: boolean
  initialPath: 'p2p-lan' | 'p2p-ice' | 'relay-turn' | 'relay-tcp'
  udpPolicy: UdpPolicy
  reason: string
}

export function isLanSignalingUrl(url: string): boolean
export function resolveUdpPolicy(input?: {
  detected?: DetectedUdpPolicy
  override?: UdpPolicyOverride
  lanSignaled?: boolean
}): { udpPolicy: UdpPolicy; reason: 'user_override' | 'detected' | 'uncertain' }
export function needsTurnCredentials(input: {
  udpPolicy: UdpPolicy
  relayPolicy?: MediaRelayPolicy
  lanSignaled?: boolean
}): boolean
export function selectMediaPath(input: {
  udpPolicy: UdpPolicy
  relayPolicy?: MediaRelayPolicy
  lanSignaled?: boolean
  stunServers?: IceServerLike[]
  cloudIceServers?: IceServerLike[]
  customIceServers?: IceServerLike[]
  preferCustomFirst?: boolean
}): MediaPathPlan
