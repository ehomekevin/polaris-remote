export function normalizeFingerprint(value: unknown): string
export function normalizeFingerprints(list: unknown): string[]
export function extractSdpFingerprints(sdp: unknown): string[]
export function hasStrongFingerprint(fps: unknown): boolean
export function fingerprintsCovered(sdpFps: string[], authenticatedFps: unknown): { ok: boolean; reason?: string }
export function sameFingerprintSet(a: unknown, b: unknown): boolean
export function remoteFingerprintsFromStats(report: unknown): string[]
