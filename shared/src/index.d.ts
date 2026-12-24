export * from './contracts/drive';

export type FactMode = 'standard' | 'jev';
export type FactReason = 'off' | 'credentials' | 'budget' | 'expired' | 'backoff' | 'timeout' |
  'provider' | 'invalid' | 'sparse' | 'continuation' | 'ineligible' | 'pending' | 'incompatible' | 'audio';
export interface FactStatus {
  revision: number;
  selected: FactMode;
  effective: FactMode;
  reason?: FactReason;
  parked: boolean;
  enabled: boolean;
  lastSubject?: string;
  audioAllowed: boolean;
  hits: number;
  bypasses: number;
  fallbacks: number;
  cacheHit?: boolean;
  rankingMs?: number;
}
export interface ListeningPair {
  id: string;
  subject: string;
  samples: [string, string];
  standardIndex: 0 | 1;
  sameOrder: boolean;
  sameOpening: boolean;
  sameSet: boolean;
  cacheHits: [boolean, boolean];
  scoringCacheHit: boolean;
  rankingMs: number;
  generationMs: [number,number];
  ttsMs: [number,number];
}
