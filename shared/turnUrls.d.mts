export declare function parseTurnUrl(
  url: string
): { scheme: 'turn' | 'turns'; host: string; port: number | null; query: string } | null
export declare function parsePort(value: unknown): number | null
export declare function withTurnTlsUrls(
  urls: string | string[],
  opts?: { tlsPort?: string | number | null; tlsHost?: string | null }
): string[]
