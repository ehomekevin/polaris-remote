import type { StateMachine, TransitionEntry } from './stateMachine.mjs'

export type RoomState = 'pending' | 'active' | 'closed'

export declare const ROOM_STATES: {
  readonly PENDING: 'pending'
  readonly ACTIVE: 'active'
  readonly CLOSED: 'closed'
}

export declare const ROOM_TERMINAL_STATES: readonly ['closed']

export declare const ROOM_TRANSITIONS: Record<RoomState, readonly RoomState[]>

export function createRoomStateMachine(
  id?: string,
  onTransition?: (entry: TransitionEntry<RoomState>) => void
): StateMachine<RoomState>

export type RemoteSessionState =
  | 'idle'
  | 'requesting'
  | 'handshaking'
  | 'streaming_p2p'
  | 'streaming_turn'
  | 'streaming_ws'
  | 'reconnecting'
  | 'closing'
  | 'closed'

export declare const REMOTE_SESSION_STATES: {
  readonly IDLE: 'idle'
  readonly REQUESTING: 'requesting'
  readonly HANDSHAKING: 'handshaking'
  readonly STREAMING_P2P: 'streaming_p2p'
  readonly STREAMING_TURN: 'streaming_turn'
  readonly STREAMING_WS: 'streaming_ws'
  readonly RECONNECTING: 'reconnecting'
  readonly CLOSING: 'closing'
  readonly CLOSED: 'closed'
}

export declare const REMOTE_SESSION_TRANSITIONS: Record<
  RemoteSessionState,
  readonly RemoteSessionState[]
>

export function createRemoteSessionStateMachine(
  id?: string,
  onTransition?: (entry: TransitionEntry<RemoteSessionState>) => void
): StateMachine<RemoteSessionState>

export type SecondScreenFsmState =
  | 'idle'
  | 'provisioning'
  | 'waiting_receiver'
  | 'streaming_native'
  | 'streaming_fallback'
  | 'streaming_rtc'
  | 'reconfiguring'
  | 'stopping'

export declare const SECOND_SCREEN_STATES: {
  readonly IDLE: 'idle'
  readonly PROVISIONING: 'provisioning'
  readonly WAITING_RECEIVER: 'waiting_receiver'
  readonly STREAMING_NATIVE: 'streaming_native'
  readonly STREAMING_FALLBACK: 'streaming_fallback'
  readonly STREAMING_RTC: 'streaming_rtc'
  readonly RECONFIGURING: 'reconfiguring'
  readonly STOPPING: 'stopping'
}

export declare const SECOND_SCREEN_TRANSITIONS: Record<
  SecondScreenFsmState,
  readonly SecondScreenFsmState[]
>

export function createSecondScreenStateMachine(
  id?: string,
  onTransition?: (entry: TransitionEntry<SecondScreenFsmState>) => void
): StateMachine<SecondScreenFsmState>

export type TransferState = 'queued' | 'running' | 'paused' | 'done' | 'cancelled' | 'failed'

export declare const TRANSFER_STATES: {
  readonly QUEUED: 'queued'
  readonly RUNNING: 'running'
  readonly PAUSED: 'paused'
  readonly DONE: 'done'
  readonly CANCELLED: 'cancelled'
  readonly FAILED: 'failed'
}

export declare const TRANSFER_TERMINAL_STATES: Set<string>

export declare const TRANSFER_TRANSITIONS: Record<TransferState, readonly TransferState[]>

export function canTransitionTransferStatus(from: string, to: string): boolean

export function createTransferStateMachine(
  initial?: TransferState,
  id?: string,
  onTransition?: (entry: TransitionEntry<TransferState>) => void
): StateMachine<TransferState>

export type AuthSessionState =
  | 'signed_out'
  | 'authenticating'
  | 'authenticated'
  | 'expired'
  | 'kicked'

export declare const AUTH_STATES: {
  readonly SIGNED_OUT: 'signed_out'
  readonly AUTHENTICATING: 'authenticating'
  readonly AUTHENTICATED: 'authenticated'
  readonly EXPIRED: 'expired'
  readonly KICKED: 'kicked'
}

export declare const AUTH_TRANSITIONS: Record<AuthSessionState, readonly AuthSessionState[]>

export function createAuthStateMachine(
  initial?: AuthSessionState,
  id?: string,
  onTransition?: (entry: TransitionEntry<AuthSessionState>) => void
): StateMachine<AuthSessionState>
