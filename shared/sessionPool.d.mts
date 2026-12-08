export const DEFAULT_MAX_CONTROLLER_SESSIONS: number

export interface ControllerSlotSummary<TSession = any, TRuntime = any> {
  sessionId: string
  roomId: string
  deviceId: string
  session: TSession
  runtime: TRuntime
  createdAt: number
  lastActiveAt: number
  isActive?: boolean
}

export class ControllerSessionPool<TSession = any, TRuntime = any> {
  maxSessions: number
  onEvict: ((slot: ControllerSlotSummary<TSession, TRuntime>) => void) | null
  slots: Map<string, ControllerSlotSummary<TSession, TRuntime>>
  activeSessionId: string | null
  readonly size: number

  constructor(options?: {
    maxSessions?: number
    onEvict?: (slot: ControllerSlotSummary<TSession, TRuntime>) => void
  })

  open(entry: {
    sessionId: string
    roomId?: string
    deviceId?: string
    session: TSession
    runtime?: TRuntime
  }): {
    slot: ControllerSlotSummary<TSession, TRuntime>
    evicted: Array<ControllerSlotSummary<TSession, TRuntime>>
  }

  get(sessionId: string | null | undefined): ControllerSlotSummary<TSession, TRuntime> | null
  getByDevice(deviceId: string | null | undefined): ControllerSlotSummary<TSession, TRuntime> | null
  getByRoom(roomId: string | null | undefined): ControllerSlotSummary<TSession, TRuntime> | null
  getActive(): ControllerSlotSummary<TSession, TRuntime> | null
  switchTo(sessionId: string): ControllerSlotSummary<TSession, TRuntime> | null
  switchByDevice(deviceId: string): ControllerSlotSummary<TSession, TRuntime> | null
  updateSession(
    sessionId: string,
    updater: ((prev: TSession) => TSession) | Partial<TSession>
  ): ControllerSlotSummary<TSession, TRuntime> | null
  close(sessionId: string): {
    closed: ControllerSlotSummary<TSession, TRuntime> | null
    nextActive: ControllerSlotSummary<TSession, TRuntime> | null
  }
  list(): Array<ControllerSlotSummary<TSession, TRuntime>>
  clear(): Array<ControllerSlotSummary<TSession, TRuntime>>
}
