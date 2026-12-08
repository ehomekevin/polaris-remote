import type { KeyObject } from 'node:crypto'

export type DeviceKeyAlg = 'ed25519' | 'p256'
export type BindingLevel = 'verified' | 'session' | 'unverified'
export interface ControllerE2e { v: number; kex: 'x25519'; ephPub: string; sig: string }
export interface HostAuth {
  v: number
  alg: DeviceKeyAlg
  publicKeyHex: string
  kex: 'x25519'
  ephPub: string
  ts: number
  sig: string
  [extra: string]: unknown
}
export interface SessionKeys { K: Buffer; hs: string }
export interface SdpBinding { v: number; epoch: number; seq: number; iceRestart: boolean; fps: string[]; peerFps?: string[]; mac: string }

export const E2E_VERSION: number
export const E2E_MAX_SKEW_MS: number
export function canonicalStringify(value: unknown): string
export function hkdf(ikm: Buffer | Uint8Array, salt: Buffer | Uint8Array | null, info: string, length?: number): Buffer
export function normalizeDeviceKey(alg: unknown, publicKeyHex: unknown): { alg: DeviceKeyAlg; publicKeyHex: string } | null
export function signWithDeviceKey(key: { alg?: string; privateKeyPem: string }, bytes: Buffer): string
export function verifyDeviceSignature(key: { alg?: string; publicKeyHex: string }, bytes: Buffer, signatureHex: unknown): boolean
export function generateEphemeral(): { publicKeyHex: string; privateKey: KeyObject }
export function x25519(privateKey: KeyObject, peerPublicKeyHex: string): Buffer
export function buildControllerTranscript(args: Record<string, unknown>): Buffer
export function buildHostTranscript(args: Record<string, unknown>): Buffer
export function deriveSessionKeys(sharedSecret: Buffer, hostTranscript: Buffer): SessionKeys
export function verificationCode(hs: string): string
export function createControllerE2e(args: {
  alg?: string
  privateKeyPem: string
  publicKeyHex: string
  sessionId: string
  controllerClientId: string
  hostClientId: string
  ts: number
}): { e2e: ControllerE2e; ephPrivate: KeyObject }
export function verifyControllerE2e(args: {
  e2e: unknown
  controllerPub: string
  controllerAlg?: string
  sessionId: string
  controllerClientId: string
  hostClientId: string
  ts: number
}): { ok: boolean; reason?: string }
export function createHostAuth(args: {
  alg?: string
  privateKeyPem: string
  publicKeyHex: string
  sessionId: string
  controllerClientId: string
  hostClientId: string
  controllerPub: string
  controllerAlg?: string
  controllerE2e: ControllerE2e
  ts?: number
  extra?: Record<string, unknown>
}): { hostAuth: HostAuth; keys: SessionKeys }
export function verifyHostAuth(args: {
  hostAuth: unknown
  controllerEphPrivate: KeyObject
  controllerPub: string
  controllerAlg?: string
  controllerE2e: ControllerE2e
  sessionId: string
  controllerClientId: string
  hostClientId: string
  nowMs?: number
  maxSkewMs?: number
}): { ok: boolean; reason?: string; hostPub?: string; hostAlg?: DeviceKeyAlg; keys?: SessionKeys }
export function bindingKey(K: Buffer, role: string): Buffer
export function buildBindingTranscript(args: Record<string, unknown>): Buffer
export function signBinding(args: {
  K: Buffer
  hs: string
  sessionId: string
  role: 'controller' | 'host'
  kind: 'offer' | 'answer'
  epoch?: number
  seq: number
  iceRestart?: boolean
  sdp: string
  peerSdp?: string
}): SdpBinding
export function verifyBinding(args: {
  K: Buffer
  hs: string
  sessionId: string
  peerRole: 'controller' | 'host'
  kind: 'offer' | 'answer'
  bind: unknown
  sdp: string
  localSdp?: string
  lastSeq?: number
  pinnedFps?: string[] | null
}): { ok: boolean; reason?: string; seq?: number; fps?: string[] }
export function classifyBindingLevel(args: { bound: boolean; keyKnown: boolean }): BindingLevel
