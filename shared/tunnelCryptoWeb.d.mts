export const RECORD_OVERHEAD: number
export const REKEY_INTERVAL: number
export const SEAL_WINDOW: number
export interface WebDirKeys { key: Uint8Array; prefix: Uint8Array; tunnelId: string; dir: string; startAt?: number }
export function createSealerWeb(args: WebDirKeys): { seal(type: number, plaintext: Uint8Array): Promise<Uint8Array> }
export function createOpenerWeb(args: WebDirKeys): { open(record: Uint8Array | ArrayBuffer): Promise<{ type: number; plaintext: Uint8Array }> }
export function createMessageSealerWeb(rawKey: Uint8Array, dir: string): Promise<{ seal(text: string): Promise<string> }>
export function createMessageOpenerWeb(rawKey: Uint8Array, dir: string): Promise<{ open(sealed: unknown): Promise<string | null> }>
