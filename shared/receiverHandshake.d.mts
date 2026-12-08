import type { KeyObject } from 'node:crypto'

export type ReceiverRuntime = 'web' | 'tv'
export type ReceiverKeyProtection = 'webcrypto' | 'keystore' | 'software'
export interface ReceiverHello {
  v: 2
  alg: 'p256'
  publicKeyHex: string
  runtime: ReceiverRuntime
  name: string
  keyProtection: ReceiverKeyProtection
  kex: 'p256'
  ephPub: string
  commit: string
  screen?: Record<string, unknown> | null
}
export interface DeviceLink { alg: 'ed25519'; publicKeyHex: string; sig: string }
export interface HostChallenge {
  v: 2
  hostAlg: 'p256'
  hostPub: string
  hostName: string
  kex: 'p256'
  hostEphPub: string
  nonceH: string
  sig: string
  deviceLink?: DeviceLink
  known: boolean
  hubVersion: string
}
export interface ReceiverAuth { v: 2; nonceR: string; sig: string }
export interface ReceiverKeys { K: Buffer; hs: string; code: string; tunnelId: string }
export interface HostPending { hello: ReceiverHello; hostEphPrivate: KeyObject; hostTranscript: Buffer; hostSig: string }
export interface ReceiverPending { key: { publicKeyHex: string; privateKeyPem: string }; nonceR: string; ephPrivate: KeyObject; hello: ReceiverHello }

export const RECEIVER_HS_VERSION: 2
export const RECEIVER_HS_PROTO: string
export const RECEIVER_DEVICE_LINK_PROTO: string
export const RECEIVER_RUNTIMES: ReceiverRuntime[]
export const RECEIVER_KEY_PROTECTIONS: ReceiverKeyProtection[]
export const RECEIVER_RECORD_BINARY: 1
export const RECEIVER_RECORD_CONTROL: 2
export function p256PrivateKeyFromScalar(dHex: string): KeyObject
export function p256PublicKeyHex(keyObject: KeyObject): string
export function generateP256Identity(): { publicKeyHex: string; privateKeyPem: string }
export function generateP256Ephemeral(): { publicKeyHex: string; privateKey: KeyObject }
export function p256Ecdh(privateKey: KeyObject, peerPublicKeyHex: string): Buffer
export function receiverCommit(args: { nonceR: string; publicKeyHex: string; ephPub: string }): string
export function buildReceiverHostTranscript(args: {
  receiverAlg?: string
  receiverPub: string
  receiverEphPub: string
  commit: string
  hostAlg?: string
  hostPub: string
  hostEphPub: string
  nonceH: string
}): Buffer
export function buildReceiverTranscript(args: { hostTranscript: Buffer; hostSig: string; nonceR: string }): Buffer
export function receiverSasCode(hs: string): string
export function receiverTunnelId(hs: string): string
export function deriveReceiverKeys(sharedSecret: Buffer, receiverTranscript: Buffer): ReceiverKeys
export function buildDeviceLinkTranscript(args: { hostPub: string }): Buffer
export function signDeviceLink(key: { privateKeyPem: string; publicKeyHex: string }, hostPub: string): DeviceLink
export function verifyDeviceLink(link: unknown, hostPub: string): boolean
export function parseReceiverHello(msg: unknown): ReceiverHello | null
export function createHostChallenge(args: {
  hostKey: { publicKeyHex: string; privateKeyPem: string }
  hello: unknown
  hostName?: string
  deviceLink?: DeviceLink | null
  known?: boolean
  hubVersion?: string
  nonceH?: string
  eph?: { publicKeyHex: string; privateKey: KeyObject }
}): { challenge: HostChallenge; pending: HostPending }
export function verifyReceiverAuth(args: { pending: HostPending; auth: unknown }): ({ ok: true } & ReceiverKeys) | { ok: false; reason: string }
export function createReceiverHello(args: {
  key: { publicKeyHex: string; privateKeyPem: string }
  runtime?: ReceiverRuntime
  name?: string
  keyProtection?: ReceiverKeyProtection
  screen?: Record<string, unknown> | null
  nonceR?: string
  eph?: { publicKeyHex: string; privateKey: KeyObject }
}): { hello: ReceiverHello; pending: ReceiverPending }
export function answerHostChallenge(args: {
  pending: ReceiverPending
  challenge: unknown
  pinnedHostPub?: string
}):
  | ({ ok: true; auth: ReceiverAuth; hostPub: string; hostName: string; deviceLinked: boolean } & ReceiverKeys)
  | { ok: false; reason: string }
