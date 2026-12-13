const checkpointKey = 'drive_journey_checkpoint_v1';
const maxAgeMs = 12 * 60 * 60 * 1000;
const maxSuppressedPlaces = 24;

export type JourneyPin = {
  id: string;
  title: string;
  coordinate: { latitude: number; longitude: number };
  distanceMeters: number;
  targetType?: string;
  isAhead?: boolean;
};

export type PendingJourneyFinish = { sessionId: string; momentId: string; reason: 'ended' | 'skipped' };
export type JourneyCheckpoint = {
  owner: string;
  sessionId: string;
  savedAt: number;
  dismissed: string[];
  pin?: JourneyPin;
  finish?: PendingJourneyFinish;
};

type CheckpointStorage = {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
};

let writes = Promise.resolve();

export async function readJourneyCheckpoint(storage: CheckpointStorage, owner: string, keepHistory: boolean, now = Date.now()) {
  await writes;
  const raw = await storage.getItemAsync(checkpointKey);
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as JourneyCheckpoint;
    if (value.owner !== owner || !/^drive_\d+_[a-z0-9]+$/.test(value.sessionId) ||
        !Number.isFinite(value.savedAt) || value.savedAt > now || now - value.savedAt > maxAgeMs) return undefined;
    const finish = value.finish?.sessionId === value.sessionId && typeof value.finish.momentId === 'string' &&
      value.finish.momentId.length <= 160 && ['ended', 'skipped'].includes(value.finish.reason) ? value.finish : undefined;
    const pin = value.pin;
    const validPin = pin && typeof pin.id === 'string' && typeof pin.title === 'string' &&
      Number.isFinite(pin.coordinate?.latitude) && Number.isFinite(pin.coordinate?.longitude) &&
      Number.isFinite(pin.distanceMeters);
    return { owner, sessionId: value.sessionId, savedAt: value.savedAt, finish,
      dismissed: keepHistory && Array.isArray(value.dismissed)
        ? value.dismissed.filter(id => typeof id === 'string' && id.length <= 256).slice(-maxSuppressedPlaces) : [],
      pin: keepHistory && validPin ? pin : undefined };
  } catch {
    return undefined;
  }
}

export function saveJourneyCheckpoint(storage: CheckpointStorage, value?: JourneyCheckpoint) {
  const pin = value?.pin;
  const write = writes.then(() => value
    ? storage.setItemAsync(checkpointKey, JSON.stringify({
      ...value,
      dismissed: value.dismissed.slice(-maxSuppressedPlaces),
      pin: pin && { id: pin.id, title: pin.title, coordinate: pin.coordinate, distanceMeters: pin.distanceMeters, targetType: pin.targetType },
    }))
    : storage.deleteItemAsync(checkpointKey));
  writes = write.catch(() => console.warn('journey_checkpoint_write_failed'));
  return writes;
}

export function canActivateInteractiveVoice(input: { benchmark: boolean; foreground: boolean; mode?: 'walking' | 'vehicle'; authenticated: boolean }) {
  return input.benchmark && input.foreground && input.mode === 'walking' && input.authenticated;
}

export function canPollJourney(state: string | null, currentSessionId: string | null, requestedSessionId: string) {
  return state === 'active' && currentSessionId === requestedSessionId;
}
