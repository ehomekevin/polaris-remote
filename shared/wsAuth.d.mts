export interface WsAuthTokens {
  hubToken?: string
  accountToken?: string
}

export const WS_AUTH_PROTOCOL: string
export function buildWsAuthProtocols(tokens?: WsAuthTokens): string[]
export function buildWsAuthHeaders(tokens?: WsAuthTokens): Record<string, string>
export function parseWsAuthProtocols(headerValue: string | undefined | null): { hubToken: string; accountToken: string }
export function selectWsAuthProtocol(protocols: Set<string>): string | false
export function splitWsAuthUrl(url: string): { url: string; hubToken: string; accountToken: string }
export function stripWsAuthUrl(url: string): string
