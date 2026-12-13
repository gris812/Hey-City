import assert from 'node:assert/strict';
import { once } from 'node:events';

async function run(): Promise<void> {
  process.env.AUTH_DISABLED = 'true';

  const { createApp } = await import('../src/app');
  const app = createApp();

  const listener = app.listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    const address = listener.address() as { port: number };
    await verifyRoutes(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  }
}

async function verifyRoutes(baseUrl: string): Promise<void> {
  const missingMedia = await fetch(`${baseUrl}/media/missing.mp3`);
  assert.equal(
    missingMedia.headers.get('cross-origin-resource-policy'),
    'cross-origin',
    'WebApp may play media served from the API sibling origin'
  );
  process.env.AUTH_DISABLED = 'false';
  process.env.NODE_ENV = 'test';
  const guestHeaders = { 'x-hey-city-guest-id': 'guest_test123_abcdefg' };
  const guestStart = await post<{ sessionId: string }>(
    baseUrl,
    '/drive/session/start',
    {
      themeTags: ['mixed'],
      narrationStyle: 'documentary',
      lengthSec: 90,
      leadTimeMin: 2,
      voiceId: 'dana',
      language: 'en',
      autoplay: true,
    },
    guestHeaders
  );
  assert.ok(guestStart.sessionId.startsWith('drive_'));
  const guestPing = await post<{
    nextAction: 'PLAY' | 'NONE';
    aheadDiscovery?: { decision: { type: string; reason?: string } };
  }>(
    baseUrl,
    '/drive/session/ping',
    {
      sessionId: guestStart.sessionId,
      lat: 40.7074,
      lng: -74.0104,
      heading: 180,
      speed: 35,
      timestamp: Date.now(),
      accuracyMeters: 15,
    },
    guestHeaders
  );
  assert.ok(guestPing.aheadDiscovery, 'guest Explore receives Ahead Discovery diagnostics');
  const foreignResume = await post<{ sessionId: string; resumed: boolean }>(baseUrl, '/drive/session/start',
    { resumeSessionId: guestStart.sessionId }, { 'x-hey-city-guest-id': 'guest_other123_abcdefg' });
  assert.equal(foreignResume.resumed, false);
  assert.notEqual(foreignResume.sessionId, guestStart.sessionId);
  const guestResume = await post<{ sessionId: string; resumed: boolean; mode: string }>(baseUrl, '/drive/session/start',
    { resumeSessionId: guestStart.sessionId }, guestHeaders);
  assert.equal(guestResume.resumed, true);
  assert.equal(guestResume.sessionId, guestStart.sessionId);
  assert.equal(guestResume.mode, 'vehicle');
  await post(
    baseUrl,
    '/drive/session/stop',
    { sessionId: guestStart.sessionId },
    guestHeaders
  );
  process.env.AUTH_DISABLED = 'true';

  const start = await post<{ sessionId: string }>(baseUrl, '/sessions/start', {
      themeTags: ['government'],
      narrationStyle: 'documentary',
      lengthSec: 40,
      leadTimeMin: 2,
      voiceId: 'artur',
      language: 'en',
      autoplay: true,
    });
  assert.ok(start.sessionId.startsWith('drive_'));

  const first = await post<{
      nextAction: 'PLAY' | 'NONE';
      momentId?: string;
      decision?: { type: string; poiId?: string };
      narrativePlan?: { poiId: string; mode: string; safety: { vehicleSafe: boolean } };
      estimatedDurationSec?: number;
      transcriptText?: string;
  }>(baseUrl, `/sessions/${start.sessionId}/context`, {
      lat: 40.7074,
      lng: -74.0104,
      heading: 180,
      speed: 35,
      timestamp: Date.now(),
    });
  assert.equal(first.nextAction, 'PLAY');
  assert.equal(first.decision?.type, 'trigger_story');
  assert.equal(first.narrativePlan?.mode, 'vehicle');
  assert.equal(first.narrativePlan?.safety.vehicleSafe, true);
  assert.ok(first.estimatedDurationSec);
  assert.ok(first.estimatedDurationSec >= 30);
  assert.ok(first.estimatedDurationSec <= 45);
  assert.ok(first.transcriptText?.length);

  const second = await post<{
      nextAction: 'PLAY' | 'NONE';
      decision?: { type: string; reason?: string };
  }>(baseUrl, `/sessions/${start.sessionId}/context`, {
      lat: 40.7073,
      lng: -74.0105,
      heading: 90,
      speed: 35,
      timestamp: Date.now(),
    });
  assert.equal(second.nextAction, 'NONE');
  assert.equal(second.decision?.type, 'hold');
  assert.equal(second.decision?.reason, 'already_listening');

  const storyEnd = await post<{
      ok: boolean;
      activeStoryWasPlaying: boolean;
      reason: string;
  }>(baseUrl, `/sessions/${start.sessionId}/story/end`, {
      reason: 'skipped',
      momentId: first.momentId,
    });
  assert.equal(storyEnd.ok, true);
  assert.equal(storyEnd.activeStoryWasPlaying, true);
  assert.equal(storyEnd.reason, 'skipped');

  const afterStoryEnd = await post<{
      nextAction: 'PLAY' | 'NONE';
      decision?: { type: string; reason?: string };
  }>(baseUrl, `/sessions/${start.sessionId}/context`, {
      lat: 40.7073,
      lng: -74.0105,
      heading: 90,
      speed: 35,
      timestamp: Date.now(),
    });
  assert.equal(afterStoryEnd.nextAction, 'NONE');
  assert.equal(afterStoryEnd.decision?.type, 'hold');
  assert.equal(afterStoryEnd.decision?.reason, 'cooldown_active');

  const reattached = await post<{ sessionId: string; resumed: boolean }>(baseUrl, '/drive/session/start',
    { resumeSessionId: start.sessionId, pendingFinish: { reason: 'ended', momentId: first.momentId } });
  assert.equal(reattached.resumed, true);
  assert.equal(reattached.sessionId, start.sessionId);
  const { getSession } = await import('../src/services/driveSession');
  assert.equal(getSession(start.sessionId)?.journeyState.getActiveMoment(), undefined);
  assert(getSession(start.sessionId)?.spokenProviderIds?.has(first.decision!.poiId!));
  const missing = await post<{ sessionId: string; resumed: boolean }>(baseUrl, '/drive/session/start',
    { resumeSessionId: 'drive_12345_missing' });
  assert.equal(missing.resumed, false);
  assert.notEqual(missing.sessionId, start.sessionId);

  const interrupted = await post<{ nextAction: string; momentId: string; poi: { place_id: string } }>(
    baseUrl, `/sessions/${missing.sessionId}/context`, {
      lat: 40.7074, lng: -74.0104, heading: 180, speed: 35, timestamp: Date.now(),
    }
  );
  assert.equal(interrupted.nextAction, 'PLAY');
  assert.equal(getSession(missing.sessionId)?.journeyState.getActiveMoment()?.momentId, interrupted.momentId);
  const recovered = await post<{ sessionId: string; resumed: boolean }>(baseUrl, '/drive/session/start', {
    resumeSessionId: missing.sessionId,
    pendingFinish: { reason: 'ended', momentId: interrupted.momentId },
  });
  assert.equal(recovered.resumed, true);
  const recoveredSession = getSession(recovered.sessionId);
  assert.equal(recoveredSession?.journeyState.getActiveMoment(), undefined);
  assert(recoveredSession?.spokenProviderIds?.has(interrupted.poi.place_id));
  for (let refresh = 0; refresh < 3; refresh++) {
    const replay = await post<{ nextAction: string; poi?: { place_id: string } }>(baseUrl, `/sessions/${recovered.sessionId}/context`, {
      lat: 40.7074, lng: -74.0104, heading: 180, speed: 35, timestamp: Date.now() + refresh * 1000,
    });
    if (replay.nextAction === 'PLAY') assert.notEqual(replay.poi?.place_id, interrupted.poi.place_id);
  }

  const nearby = await get<{ candidates: Array<{ place_id: string; name: string }> }>(
    baseUrl,
    '/pois/nearby?lat=40.7074&lng=-74.0104&speed=35&theme=government'
  );
  assert.ok(nearby.candidates.length > 0);
  assert.ok(nearby.candidates.some((candidate) => candidate.place_id === 'poi_federal_hall'));

  const story = await post<{
      transcriptText: string;
      estimatedDurationSec: number;
      audioUrl: string;
  }>(baseUrl, '/stories/generate', {
      poiId: 'poi_federal_hall',
      lang: 'en',
      theme: 'government',
      style: 'documentary',
      lengthSec: 40,
      voiceId: 'artur',
      context: 'drive_discovery',
    });
  assert.match(story.transcriptText, /Offline demonstration/);
  assert.doesNotMatch(story.transcriptText, /Category:|Source:|https?:/);
  assert.ok(story.estimatedDurationSec >= 30);
  assert.ok(story.estimatedDurationSec <= 45);
  assert.ok(story.audioUrl.startsWith('https://example.com/tts/'));

  const sample = await post<{ transcriptText: string; audioUrl: string }>(
    baseUrl,
    '/stories/voice-sample',
    { voiceId: 'dana', lang: 'ru' }
  );
  assert.match(sample.transcriptText, /Я Dana/);
  assert.ok(sample.audioUrl.startsWith('https://example.com/tts/dana/'));

  console.log('httpAliases tests passed');
}

async function post<T>(baseUrl: string, url: string, body: object, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(baseUrl + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return readResponse<T>(response);
}

async function get<T>(baseUrl: string, url: string): Promise<T> {
  return readResponse<T>(await fetch(baseUrl + url));
}

async function readResponse<T>(response: Response): Promise<T> {
  const data = await response.json() as T | { error?: string };
  if (!response.ok) {
    throw new Error(typeof data === 'object' && data && 'error' in data ? data.error : `HTTP ${response.status}`);
  }
  return data as T;
}

void run();
