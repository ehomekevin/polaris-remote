export type TrustPermission = 'full' | 'view' | 'second-screen'
export type TrustSource = 'account' | 'code' | 'lan-pairing' | 'manual' | 'legacy' | 'receiver-pairing'

export const TRUST_PERMISSIONS: readonly TrustPermission[]
export const TRUST_SOURCES: readonly TrustSource[]
export const RECEIVER_ONLY_RUNTIMES: readonly string[]

export function normalizePermission(value: unknown, fallback?: TrustPermission): TrustPermission
export function normalizeTrustSource(value: unknown, fallback?: TrustSource): TrustSource
export function minPermission(a: unknown, b: unknown): TrustPermission
export function permissionForMode(mode: unknown): TrustPermission
export function capPermissionForRuntime(permission: unknown, runtime: unknown): TrustPermission
export function capPermissionForKey(permission: unknown, key?: { alg?: unknown; runtime?: unknown }): TrustPermission
export function modeForPermission(permission: unknown): 'control' | 'view' | null
export function isControlAllowed(permission: unknown, msg: { type?: string; [k: string]: unknown } | null | undefined): boolean
export function isRpcAllowed(permission: unknown, action: unknown): boolean
