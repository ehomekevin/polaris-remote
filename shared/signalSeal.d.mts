export const SEALED_SIGNAL_TYPES: Set<string>
export const SIGNAL_SEAL_VERSION: number
export interface SignalSealRegistry {
  register(peerClientId: string, sessionId: string, role: 'host' | 'controller', keys: { c2h: Uint8Array; h2c: Uint8Array }): Promise<void>
  unregisterSession(sessionId: string): void
  isBound(peerClientId: string): boolean
  send<M extends Record<string, any>>(msg: M, transmit: (msg: Record<string, any>) => boolean): boolean
  receive<M extends Record<string, any>>(msg: M, deliver: (msg: M) => void): void
}
export function createSignalSealRegistry(opts?: {
  now?: () => number
  onReject?: (info: { peer: string; type: string; reason: string }) => void
}): SignalSealRegistry
export const signalSeal: SignalSealRegistry
