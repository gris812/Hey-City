import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { factTrial as cfg, media, openai, server } from '../src/config';
import { createSession, finishActiveStory, stopSession } from '../src/services/driveSession';
import { fieldEntities } from './narrativeBenchmark';
import { syntheticAnswer } from './benchmarkFactRanking';
import { factBatch, decodeScores, requestScores } from '../src/ai/jevFactScorer';
import { reviewedPlaceEvidence } from '../src/services/reviewedPlaceEvidence';
import {
  changeTrial,
  FactRanker,
  gate,
  observeStop,
  planStory,
  rememberStory,
  startTrial,
  trialFor,
  trialStatus,
} from '../src/services/factRanking';
import { selectedStoryPlanner } from '../src/services/selectedStoryPlan';
import { narrativeFingerprint, narrativeGenerator } from '../src/services/narrativeGenerator';
import { canPreview, listeningPair, labelPair, voteOnPair } from '../src/services/listeningPair';
import { verifiedItems, normalizeEvidence } from '../src/services/evidence';
import { prepareNarrative } from '../src/services/narrativePlan';
import { evaluateAheadDiscovery } from '../src/services/aheadDiscovery';
import { selectStory } from '../src/services/selectedStory';
import * as db from '../src/services/database';

async function run() {
  assert.equal(cfg.enabled, false);
  const sha = '1'.repeat(40);
  process.env.GIT_SHA = sha;
  server.nodeEnv = 'staging';
  Object.assign(cfg, {
    enabled: true,
    apiKey: 'mock-only',
    testerId: 'tester',
    budgetUsd: 0.05,
    requests: 10,
    pairs: 1,
    expiresAt: Date.now() + 60000,
    timeoutMs: 100,
  });
  const params = {
    mode: 'walking' as const,
    themeTags: ['history'],
    narrationStyle: 'documentary',
    lengthSec: 30,
    leadTimeMin: 2,
    voiceId: 'dana',
    language: 'ru',
    autoplay: true,
  };
  const session = createSession('tester', params),
    other = createSession('second', params);
  startTrial(session, undefined);
  assert(!trialFor(session));
  startTrial(session, '0'.repeat(40));
  assert(!trialFor(session));
  startTrial(other, sha);
  assert(!trialFor(other));
  startTrial(session, sha);
  const t = trialFor(session)!;
  assert.equal(t.selected, 'standard');
  // Exercise the registered HTTP endpoint through the existing signed auth middleware.
  const { createApp } = await import('../src/app');
  const { jwt } = await import('../src/config');
  const { sign } = await import('jsonwebtoken');
  const listener = createApp().listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    const { port } = listener.address() as { port: number };
    const post = async (userId: string, action = 'status', revision = 0, mode = 'jev') => {
      const reply = await fetch('http://127.0.0.1:' + port + '/sessions/story-comparison', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + sign({ userId, email: 'fixture@example.com' }, jwt.secret),
        },
        body: JSON.stringify({ sessionId: session.id, sha, action, mode, revision }),
      });
      await reply.text();
      return reply.status;
    };
    assert.equal(await post('second'), 404);
    assert.equal(await post('tester'), 200);
    assert.equal(await post('tester', 'select'), 409);
    observeStop(session, 0, Date.now(), 8);
    assert.equal(await post('tester', 'select'), 200);
    assert.equal(await post('tester', 'select', 0, 'standard'), 409);
    assert.equal(await post('tester', 'select', 1, 'standard'), 200);
    assert.equal(t.selected, 'standard');
  } finally {
    listener.close();
  }
  const c = fieldEntities().find((x) => x.candidate.name.includes('Heartland'))!.candidate;
  const evidence = reviewedPlaceEvidence(c)!;
  const planner = selectedStoryPlanner(session, params, c, evidence, 'short', false);
  const source = { standard: planner(), plan: planner, style: params.narrationStyle };
  const items = verifiedItems(evidence);
  const batch = factBatch(evidence, items);
  const payload = JSON.parse(batch.body);
  assert.deepEqual(Object.keys(payload).sort(), ['model', 'questions', 'state']);
  assert.equal(Object.keys(payload.questions).length, 4 * items.length);
  for (const hidden of [
    c.providerId,
    String(c.latitude),
    session.id,
    items[0].id,
    items[0].sourceUrl!,
    'tester',
    'https://',
    'documentary',
  ])
    assert(!batch.body.includes(hidden));
  assert.throws(() => factBatch(evidence, items.slice(0, 2)));
  assert.throws(() => factBatch(evidence, [...items, items[0]]));
  const mock = syntheticAnswer(batch.body);
  for (const bad of [
    mock.replace('"c0_origin":', '"c0_origin":{},"c0_origin":'),
    mock.replace('c0_origin', 'unknown'),
    mock.replace(/"score":\d/, '"score":9'),
    mock.replace('jev-1.16.0', 'other'),
    mock.replace('"score":0', '"score":null'),
  ])
    assert.throws(() => decodeScores(bad, batch));
  let calls = 0;
  const scorer = new FactRanker(
    async () => {},
    async (b, signal) =>
      requestScores(b, signal, async (url, init) => {
        assert.equal(String(url), 'https://api.typesafe.ai/v1/systemone');
        assert.equal(init?.method, 'POST');
        calls++;
        return new Response(syntheticAnswer(String(init?.body)));
      }),
  );
  const a = await scorer.rank(session, source);
  assert.deepEqual(a.result, source.standard);
  assert.equal(calls, 0);
  changeTrial(session, t, 'jev');
  const [b, warm] = await Promise.all([scorer.rank(session, source), scorer.rank(session, source)]);
  assert(b.result.brief.rankingKey);
  assert(warm.cacheHit);
  assert.equal(calls, 1);
  assert.deepEqual(b.result.plan.safety, a.result.plan.safety);
  assert.equal(b.result.plan.targetDurationSec, a.result.plan.targetDurationSec);
  assert.deepEqual(b.result.brief.evidence, a.result.brief.evidence);
  assert.notDeepEqual(b.result.plan.evidenceRefs, a.result.plan.evidenceRefs);
  const finger = (p: typeof source.standard) =>
    narrativeFingerprint({ ...p, language: 'ru', narrationStyle: params.narrationStyle });
  assert.notEqual(finger(a.result), finger(b.result));
  assert.deepEqual(b.result, warm.result);
  const same = JSON.parse(mock);
  for (const answer of Object.values(same.answers) as { score: number }[]) answer.score = 1;
  const tie = decodeScores(JSON.stringify(same), batch);
  assert.deepEqual(planner(tie.ranking).plan.evidenceRefs, a.result.plan.evidenceRefs);
  const renders = { url: 'sample', cached: false, generation: 3, tts: 5 };
  const both = new Set(
    Array.from(
      { length: 20 },
      (_, i) => labelPair(a.result, b.result, renders, renders, 2, false, i).standardIndex,
    ),
  );
  assert.equal(both.size, 2);
  for (const code of [401, 402, 403, 429, 500, 503, 200, 0]) {
    let n = 0;
    const broken = new FactRanker(
      async () => {},
      async (candidate, signal) =>
        requestScores(candidate, signal, async () => {
          n++;
          if (!code) throw Error('offline');
          return new Response('{}', { status: code });
        }),
    );
    const failed = await broken.rank(session, source);
    assert.deepEqual(failed.result, a.result);
    assert.equal((await broken.rank(session, source)).reason, 'backoff');
    assert.equal(n, 1);
  }
  const slow = new FactRanker(
    async () => {},
    async () => {
      await delay(125);
      return decodeScores(mock, batch);
    },
  );
  assert.equal((await slow.rank(session, source)).reason, 'timeout');
  await delay(45);
  assert.equal(trialStatus(t).effective, 'standard');
  const late = new FactRanker(
    async () => {},
    async () => {
      await delay(10);
      return decodeScores(mock, batch);
    },
  );
  const pending = late.rank(session, source);
  const ctrl = new AbortController();
  session.storyRequest = ctrl;
  changeTrial(session, t, 'standard');
  changeTrial(session, t, 'jev');
  assert(ctrl.signal.aborted);
  session.storyRequest = undefined;
  assert.deepEqual((await pending).result, source.standard);
  cfg.enabled = false;
  assert.equal((await scorer.rank(session, source)).reason, 'off');
  cfg.enabled = true;
  cfg.budgetUsd = 0;
  assert.equal(gate(), 'budget');
  cfg.budgetUsd = 0.05;
  cfg.expiresAt = 1;
  assert.equal(gate(), 'expired');
  cfg.expiresAt = Date.now() + 120000;
  server.nodeEnv = 'production';
  assert(!trialFor(session));
  assert.deepEqual((await scorer.rank(session, source)).result, a.result);
  server.nodeEnv = 'staging';
  changeTrial(session, t, 'standard');
  assert.equal(finger((await scorer.rank(session, source)).result), finger(a.result));
  assert.equal(calls, 1);
  changeTrial(session, t, 'jev');
  const weak = normalizeEvidence({ id: 'x', name: 'Unknown', category: 'museum' }, 'Unknown museum.', 'curated');
  assert(!verifiedItems(weak).length);
  assert.throws(() =>
    prepareNarrative({ ...a.result.plan, poiId: 'x', placeName: 'Unknown' }, weak, {
      language: 'ru',
      level: 'short',
    }),
  );
  assert.throws(() =>
    prepareNarrative({ ...a.result.plan, poiId: 'mismatch' }, evidence, { language: 'ru', level: 'short' }),
  );
  // Real session, actual plan, fake transport and non-audio byte sentinel only.
  const dir = await mkdtemp(join(tmpdir(), 'rank58-'));
  media.directory = dir;
  openai.apiKey = 'fixture';
  let jev = 0,
    tts = 0,
    slots = 0;
  Object.assign(db, {
    transaction: async (work: Function) =>
      work(async (sql: string) => {
        if (sql.includes('INSERT')) slots++;
        return [{ n: '0' }];
      }),
  });
  global.fetch = async (url, init) => {
    if (String(url).includes('/audio/speech')) {
      tts++;
      return new Response(new Uint8Array([1, 2, 3]));
    }
    assert.equal(String(url), 'https://api.typesafe.ai/v1/systemone');
    jev++;
    return new Response(syntheticAnswer(String(init?.body)));
  };
  narrativeGenerator.generate = async () => ({ providerId: 'fixture', text: 'test-sentinel', cached: false });
  observeStop(session, 25, Date.now(), 5);
  assert(!canPreview(session));
  observeStop(session, 0, Date.now(), 5);
  assert(canPreview(session));
  const actual = await planStory(session, planner, params.narrationStyle);
  rememberStory(session, actual);
  const before = session.journeyState.getSnapshot();
  const pair = await listeningPair(session, new AbortController().signal);
  assert.notEqual(pair.samples[0], pair.samples[1]);
  assert.equal(jev, 1);
  assert.equal(tts, 2);
  assert.equal(slots, 2);
  assert.deepEqual((await listeningPair(session, new AbortController().signal)).samples, pair.samples);
  assert.equal(tts, 2);
  assert.deepEqual(session.journeyState.getSnapshot().recent, before.recent);
  assert.equal(await voteOnPair(other, pair.id, 1), false);
  assert.equal(await voteOnPair(session, pair.id, 3), false);
  assert.equal(await voteOnPair(session, pair.id, 1), true);
  assert.equal(await voteOnPair(session, pair.id, 0), false);
  observeStop(session, -1, Date.now(), 5);
  await assert.rejects(listeningPair(session, new AbortController().signal));
  const next = fieldEntities().find((x) => x.candidate.name.includes('Mojave River'))!.candidate;
  await evaluateAheadDiscovery({
    sessionId: session.id,
    movement: {
      latitude: next.latitude,
      longitude: next.longitude,
      headingDegrees: 0,
      speedMps: 0,
      accuracyMeters: 10,
      timestamp: new Date().toISOString(),
    },
    provider: {
      name: 'google',
      searchAhead: async () => [{ ...next, providerTypes: ['museum'], targetType: 'museum' }],
    },
  });
  await assert.rejects(selectStory(session.id, session.userId, 'unknown', 'short'));
  await selectStory(session.id, session.userId, next.providerId, 'short', 'ru', 'first');
  const active = session.journeyState.getActiveMoment()!;
  assert(active);
  assert(!canPreview(session));
  const continuation = session.storyContinuation;
  changeTrial(session, t, 'standard');
  assert.deepEqual(session.journeyState.getActiveMoment(), active);
  assert.equal(session.storyContinuation, continuation);
  await assert.rejects(selectStory(session.id, session.userId, next.providerId, 'short', 'ru', 'first'));
  await finishActiveStory(session.id, 'ended', active.momentId);
  const count = jev;
  await selectStory(session.id, session.userId, next.providerId, 'short', 'ru', 'second');
  assert.equal(jev, count);
  const second = session.journeyState.getActiveMoment()!;
  assert.notEqual(second.momentId, active.momentId);
  await finishActiveStory(session.id, 'ended', second.momentId);
  startTrial(session, sha);
  assert.equal(trialFor(session)?.selected, 'standard');
  assert(!trialFor(session)?.last);
  stopSession(session.id);
  stopSession(other.id);
  await rm(dir, { recursive: true, force: true });
  console.log(
    'Fact ranking: A/B/A, privacy, fingerprint, stale, outage, expiry, pair reuse, manual recovery and sessions passed',
  );
}
void run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
