const RAW_API_BASE = process.env.EXPO_PUBLIC_API_URL?.trim();
const API_BASE = (RAW_API_BASE || 'http://localhost:4000').replace(/\/$/, '');
const PILOT = process.env.EXPO_PUBLIC_M4_PROFILE === 'voice-pilot' &&
  API_BASE === 'https://staging-api.heycity.stolbergco.com' &&
  /^[0-9a-f]{40}$/.test(process.env.EXPO_PUBLIC_GIT_SHA ?? '');
const IS_DEV = typeof __DEV__ !== 'undefined' && __DEV__;

export const config = {
  apiBase: API_BASE,
  apiBaseExplicit: Boolean(RAW_API_BASE),
  buildSha: process.env.EXPO_PUBLIC_GIT_SHA?.trim() || 'unstamped',
  pingIntervalSec: 10,
  standalonePilot: PILOT,
  m4NativeBenchmarkEnabled:
    (IS_DEV || PILOT) && process.env.EXPO_PUBLIC_M4_NATIVE_BENCHMARK_ENABLED === 'true',
};

export function apiConfigurationProblem(): string | null {
  if (!config.apiBaseExplicit) {
    return 'EXPO_PUBLIC_API_URL is not configured. A physical iPhone cannot use the localhost fallback; point it to the PR #17 development backend.';
  }
  return null;
}
