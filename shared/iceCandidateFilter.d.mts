export declare function parseCandidateLine(candLine: string): { ip: string; type: string } | null
export declare function isUnreachableCandidateAddress(ip: string): boolean
export declare function isAllowedCandidateLine(candLine: string, lanOnly?: boolean): boolean
export declare function isAllowedIceCandidate(
  candidate: { candidate?: string | null } | null | undefined,
  lanOnly?: boolean
): boolean
export declare function scrubSdpCandidates<T extends string | undefined>(sdp: T, lanOnly?: boolean): T
