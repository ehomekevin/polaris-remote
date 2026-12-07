export interface DeviceIdentityRecord {
  publicKeyHex: string
  privateKeyPem: string
  fingerprint: string
  createdAt?: number
}

export interface TrustedPeerRecord {
  alg?: 'ed25519' | 'p256'
  publicKeyHex: string
  fingerprint: string
  name: string
  os: string
  codeId: string
  directUrl: string
  trustedAt: number
  lastSeenAt: number
  e2eSeenAt?: number
  runtime?: string
  permission?: string
  source?: string
  remember?: boolean
  keyProtection?: string
  controlGrant?: ReceiverControlGrant
}

export interface ReceiverControlGrant {
  mode: 'control' | 'view'
  source: 'host' | 'account'
  grantedAt: number
}

export interface DeviceCertificateEnvelope {
  schema: 1
  payload: {
    purpose: 'polaris-device-cert'
    workspaceId: string
    workspaceName: string
    rootPublicKeyHex: string
    devicePublicKeyHex: string
    deviceName: string
    deviceOs: string
    issuedAt: number
    expiresAt: number | null
  }
  signatureHex: string
}

export interface WorkspaceCrlEnvelope {
  schema: 1
  payload: {
    purpose: 'polaris-workspace-crl'
    workspaceId: string
    rootPublicKeyHex: string
    rev: number
    revokedPublicKeys: string[]
    updatedAt: number
  }
  signatureHex: string
}

export interface WorkspaceSummary {
  configured: boolean
  isAdmin: boolean
  workspaceId: string
  workspaceName: string
  rootPublicKeyHex: string
  rootFingerprint: string
  deviceCert: DeviceCertificateEnvelope | null
  crl: WorkspaceCrlEnvelope | null
}

export interface PeerChallengeSignature {
  signatureHex: string
  timestampMs: number
}

export interface PeerAuthVerificationResult {
  ok: boolean
  trusted: boolean
  revoked: boolean
  trustSource: 'workspace-ca' | 'pairwise' | 'revoked' | 'none'
  workspaceId?: string
  fingerprint?: string
  reason?: string
}

export interface PeerEndpointEntry {
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  wsUrl: string
  dnsName?: string
  meshProvider?: 'tailscale' | 'generic'
  updatedAt: number
}

export interface PeerEndpointRecord {
  publicKeyHex: string
  fingerprint: string
  workspaceId: string
  name: string
  os: string
  clientId: string
  source: string
  updatedAt: number
  endpoints: PeerEndpointEntry[]
}

export function normalizePublicKeyHex(publicKeyHex: string): string
export function normalizeTrustKey(alg: unknown, publicKeyHex: unknown): { alg: 'ed25519' | 'p256'; publicKeyHex: string } | null
export function normalizeAnyPublicKeyHex(publicKeyHex: unknown): string
export function computePublicKeyFingerprint(publicKeyHex: string): string
export function loadOrCreateReceiverHostKey(options?: {
  baseDir?: string
  encryptSecret?: (plain: string) => string
  decryptSecret?: (sealed: string) => string
  deviceIdentity?: { publicKeyHex: string; privateKeyPem: string } | null
}): {
  alg: 'p256'
  publicKeyHex: string
  privateKeyPem: string
  fingerprint: string
  createdAt: number
  deviceLink: { alg: 'ed25519'; publicKeyHex: string; sig: string } | null
}
export function touchTrustedPeer(publicKeyHex: string, options?: { baseDir?: string; nowMs?: number; e2e?: boolean }): TrustedPeerRecord | null
export function computeWorkspaceId(rootPublicKeyHex: string): string
export function generateDeviceIdentity(): DeviceIdentityRecord
export function loadOrCreateDeviceIdentity(options?: {
  baseDir?: string
  encryptSecret?: (plain: string) => string
  decryptSecret?: (sealed: string) => string
}): DeviceIdentityRecord
export function buildPeerChallengePayload(params: {
  sessionId?: string
  fromClientId?: string
  targetClientId?: string
  timestampMs?: number
}): Buffer
export function signPeerChallenge(params: {
  privateKeyPem: string
  sessionId: string
  fromClientId: string
  targetClientId: string
  timestampMs?: number
}): PeerChallengeSignature
export function verifyPeerChallenge(params: {
  publicKeyHex: string
  signatureHex: string
  sessionId: string
  fromClientId: string
  targetClientId: string
  timestampMs: number
  nowMs?: number
  maxSkewMs?: number
}): { ok: true; fingerprint: string } | { ok: false; reason: string }
export function markPeerE2eSeen(publicKeyHex: string, options?: { baseDir?: string; nowMs?: number }): boolean
export function listTrustedPeers(options?: { baseDir?: string }): TrustedPeerRecord[]
export function isPeerTrusted(publicKeyHex: string, options?: { baseDir?: string }): boolean
export function trustPeer(
  peer: {
    alg?: 'ed25519' | 'p256'
    keyProtection?: string
    runtime?: string
    permission?: string
    source?: string
    remember?: boolean
    accountId?: string
    publicKeyHex: string
    name?: string
    os?: string
    codeId?: string
    directUrl?: string
  },
  options?: { baseDir?: string }
): TrustedPeerRecord
export function normalizeControlGrant(
  grant: unknown,
  key?: { alg?: string; runtime?: string }
): ReceiverControlGrant | null
export function setReceiverControlGrant(
  publicKeyHex: string,
  grant: { mode: 'control' | 'view'; source?: 'host' | 'account' } | null,
  options?: { baseDir?: string; nowMs?: number }
): TrustedPeerRecord | null
export function revokeTrustedPeer(publicKeyHex: string, options?: { baseDir?: string }): {
  ok: boolean
  removed: boolean
}
export function verifySignedCrl(
  crl: WorkspaceCrlEnvelope,
  expectedRootPublicKeyHex?: string
):
  | { ok: true; rev: number; revokedPublicKeys: string[]; rootPublicKeyHex: string; workspaceId: string }
  | { ok: false; reason: string }
export function verifyDeviceCertificate(
  cert: DeviceCertificateEnvelope,
  options?: { expectedRootPublicKeyHex?: string; crl?: WorkspaceCrlEnvelope | null; nowMs?: number }
):
  | {
      ok: true
      workspaceId: string
      workspaceName: string
      rootPublicKeyHex: string
      devicePublicKeyHex: string
      deviceFingerprint: string
      deviceName: string
      deviceOs: string
    }
  | { ok: false; reason: string; revoked?: boolean }
export function getWorkspaceState(options?: { baseDir?: string }): WorkspaceSummary
export function createWorkspaceCa(options?: {
  workspaceName?: string
  deviceName?: string
  deviceOs?: string
  baseDir?: string
  encryptSecret?: (plain: string) => string
  decryptSecret?: (sealed: string) => string
}): WorkspaceSummary
export function issueDeviceCertificate(
  params: {
    devicePublicKeyHex: string
    deviceName?: string
    deviceOs?: string
    expiresAt?: number | null
  },
  options?: { baseDir?: string; decryptSecret?: (sealed: string) => string }
): { ok: boolean; cert: DeviceCertificateEnvelope; crl: WorkspaceCrlEnvelope | null; inviteBundle: string }
export function parseInviteBundle(raw: string | Record<string, any>): {
  cert: DeviceCertificateEnvelope
  crl: WorkspaceCrlEnvelope | null
}
export function importDeviceCertificate(
  rawCertOrBundle: string | Record<string, any>,
  options?: {
    baseDir?: string
    encryptSecret?: (plain: string) => string
    decryptSecret?: (sealed: string) => string
  }
): WorkspaceSummary
export function revokeWorkspaceDevice(
  devicePublicKeyHex: string,
  options?: { baseDir?: string; decryptSecret?: (sealed: string) => string }
): { ok: boolean; crl: WorkspaceCrlEnvelope; workspace: WorkspaceSummary }
export function mergeWorkspaceCrl(
  incomingCrl: WorkspaceCrlEnvelope,
  options?: { baseDir?: string }
): { ok: boolean; updated: boolean; rev?: number; reason?: string }
export function verifyIncomingPeerAuth(params: {
  peerAuth: {
    publicKeyHex: string
    signatureHex: string
    timestampMs: number
    deviceCert?: DeviceCertificateEnvelope | null
    crl?: WorkspaceCrlEnvelope | null
  }
  sessionId: string
  fromClientId: string
  targetClientId: string
  baseDir?: string
  nowMs?: number
  maxSkewMs?: number
}): PeerAuthVerificationResult

export function recordPeerEndpoints(
  record: {
    publicKeyHex: string
    fingerprint?: string
    workspaceId?: string
    name?: string
    os?: string
    clientId?: string
    source?: string
    updatedAt?: number
    endpoints: Array<Partial<PeerEndpointEntry>>
  },
  options?: { baseDir?: string }
): PeerEndpointRecord | null

export function listKnownPeerEndpoints(options?: {
  workspaceId?: string
  publicKeyHex?: string
  baseDir?: string
}): PeerEndpointRecord[]

export function removeKnownPeerEndpoints(
  publicKeyHex: string,
  options?: { baseDir?: string }
): { ok: boolean; removed: boolean }
