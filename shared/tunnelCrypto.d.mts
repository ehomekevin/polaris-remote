import type { KeyObject } from 'node:crypto'

export interface DirKeys { key: Buffer; prefix: Buffer }
export interface Sealer { readonly counter: number; seal(type: number, plaintext: Buffer | Uint8Array): Buffer }
export interface Opener { readonly counter: number; open(record: Buffer | Uint8Array): { type: number; plaintext: Buffer } }
export interface TunnelHello {
  v: number
  purpose: 'tunnel'
  tunnelId: string
  role: 'controller' | 'host'
  alg: string
  publicKeyHex: string
  ephPub: string
  ts: number
  sig: string
}

export const RECORD_OVERHEAD: number
export const REKEY_INTERVAL: number
export const TUNNEL_DIRS: string[]
export const SEAL_WINDOW: number
export function deriveTunnelKeys(K: Buffer, tunnelId: string): { c2h: DirKeys; h2c: DirKeys }
export function nextEpochKey(key: Buffer): Buffer
export function createSealer(args: { key: Buffer; prefix: Buffer; tunnelId: string; dir: string; startAt?: number }): Sealer
export function createOpener(args: { key: Buffer; prefix: Buffer; tunnelId: string; dir: string; startAt?: number }): Opener
export function createTunnelCipher(K: Buffer, tunnelId: string, role: 'controller' | 'host'): { sealer: Sealer; opener: Opener }
export function deriveSealKeys(K: Buffer): { c2h: Buffer; h2c: Buffer }
export function createMessageSealer(key: Buffer, dir: string): { seal(text: string): string }
export function createMessageOpener(key: Buffer, dir: string): { open(sealed: unknown): string | null }
export function buildTunnelHello(args: {
  alg?: string
  privateKeyPem: string
  publicKeyHex: string
  tunnelId: string
  role: 'controller' | 'host'
  ts?: number
}): { hello: TunnelHello; ephPrivate: KeyObject }
export function verifyTunnelHello(args: {
  hello: unknown
  tunnelId: string
  expectRole: 'controller' | 'host'
  nowMs?: number
  maxSkewMs?: number
}): { ok: boolean; reason?: string; key?: { alg: string; publicKeyHex: string } }
export function deriveTunnelHelloKey(args: {
  ephPrivate: KeyObject
  controllerHello: TunnelHello
  hostHello: TunnelHello
  role: 'controller' | 'host'
}): Buffer
