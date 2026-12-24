// A handoff between mounted Live and Settings tabs. Never persisted or tied to
// profile preferences: a new journey, login or restored app starts on Standard.
export type TrialLink = {
  id: string;
  revision: number;
  hold: boolean;
  parkedUntil: number;
  busy: () => boolean;
  invalidate: () => void;
};
let current: TrialLink | undefined;
const listeners = new Set<() => void>();
export const trialLink = () => current;
export function listenTrial(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
export function bindTrial(link: TrialLink) {
  current = link;
  listeners.forEach((fn) => fn());
  return () => {
    if (current !== link) return;
    current = undefined;
    listeners.forEach((fn) => fn());
  };
}
export function acceptRevision(link: TrialLink, revision: number) {
  if (current !== link || !Number.isSafeInteger(revision) || revision < link.revision) return false;
  if (revision !== link.revision) {
    link.revision = revision;
    link.invalidate();
  }
  return true;
}
export function trialPayload(id: string) {
  return current?.id === id && current.revision ? { comparisonRevision: current.revision } : {};
}
export function trialHolding(id: string) {
  return current?.id === id && current.hold;
}
export function updateTrialMotion(id: string, speed: number | null, at: number, accuracy?: number) {
  if (current?.id === id)
    current.parkedUntil =
      speed != null &&
      speed >= 0 &&
      speed <= 1 &&
      accuracy != null &&
      accuracy > 0 &&
      accuracy <= 75 &&
      at <= Date.now()
        ? at + 25000
        : 0;
}
export function parked(link: TrialLink) {
  return current === link && link.parkedUntil > Date.now();
}
