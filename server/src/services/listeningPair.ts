import { randomInt, randomUUID } from 'node:crypto';
import type { ListeningPair } from '@heycity/shared';
import { factTrial, openai } from '../config';
import { ScoreError } from '../ai/jevFactScorer';
import { blindPair } from './blindPair';
import { isCircuitOpen } from './budget';
import { getSession, type DriveSession } from './driveSession';
import { factRanker, gate, reserveTrial, trialFor, type FrozenStory, type Planned } from './factRanking';
import { generateNarrationFromPlan, resolveCompletedNarrationAudio } from './narration';
import { recordUsage } from './usage';
import { requestContext } from './requestContext';

const prepared = new WeakMap<FrozenStory, Promise<ListeningPair>>();
const votes = new WeakSet<FrozenStory>();
export async function voteOnPair(session: DriveSession, id: unknown, choice: unknown) {
  const source = trialFor(session)?.last;
  const pair = source && (await prepared.get(source));
  if (
    !source ||
    !pair ||
    pair.id !== id ||
    votes.has(source) ||
    !canPreview(session) ||
    trialFor(session)?.last !== source ||
    (choice !== 0 && choice !== 1 && choice !== 2)
  )
    return false;
  votes.add(source);
  try {
    await recordUsage({
      anonymous: true,
      category: 'product',
      operation: 'fact_pair_review',
      metadata: {
        preference: choice === 1 ? 'tie' : choice / 2 === pair.standardIndex ? 'standard' : 'jev',
        sameOrder: pair.sameOrder,
        sameOpening: pair.sameOpening,
        sameSet: pair.sameSet,
        sourceSha: process.env.GIT_SHA,
        scoringCacheHit: pair.scoringCacheHit,
        rankingMs: pair.rankingMs,
        standardTextMs: pair.generationMs[pair.standardIndex],
        standardTtsMs: pair.ttsMs[pair.standardIndex],
        jevTextMs: pair.generationMs[1 - pair.standardIndex],
        jevTtsMs: pair.ttsMs[1 - pair.standardIndex],
      },
    });
    return true;
  } catch {
    votes.delete(source);
    return false;
  }
}
export function canPreview(session: DriveSession) {
  const t = trialFor(session);
  return (
    !!t &&
    t.selected === 'jev' &&
    t.parkedUntil > Date.now() &&
    !gate() &&
    factTrial.pairs > 0 &&
    !session.alreadyListening &&
    !session.storyRequest &&
    !session.journeyState.getActiveMoment() &&
    !session.conversationRuntime.blocksNarration() &&
    !isCircuitOpen(session.userId)
  );
}

// Compare the actual last story. No select/finish, new discovery, or Journey writes.
export async function listeningPair(session: DriveSession, signal: AbortSignal) {
  const t = trialFor(session);
  const source = t?.last;
  const revision = t?.revision;
  function check() {
    signal.throwIfAborted();
    if (
      !canPreview(session) ||
      trialFor(session) !== t ||
      getSession(session.id) !== session ||
      t?.last !== source ||
      t?.revision !== revision
    )
      throw new ScoreError('ineligible');
  }
  check();
  if (!source || !openai.apiKey) throw new ScoreError('audio');
  const existing = prepared.get(source);
  if (existing) {
    const pair = await existing;
    check();
    if ((await Promise.all(pair.samples.map(resolveCompletedNarrationAudio))).every(Boolean))
      return { ...pair, cacheHits: [true, true] as [boolean, boolean] };
    throw new ScoreError('audio');
  }
  const task = makePair(session, source, signal, check);
  prepared.set(source, task);
  try {
    return await task;
  } catch (error) {
    prepared.delete(source);
    throw error;
  }
}

async function makePair(session: DriveSession, source: FrozenStory, signal: AbortSignal, check: () => void) {
  const prefix = 'preview-' + randomUUID();
  const b = await requestContext.run({ userId: session.userId, storyCorrelationId: prefix + '-jev' }, () =>
    factRanker.rank(session, source, true),
  );
  check();
  if (!b.result.brief.rankingKey) throw new ScoreError(b.reason ?? 'ineligible');
  await reserveTrial('pair');
  const render = async (planned: Planned) => {
    check();
    const start = Date.now();
    let textAt = start;
    const result = await requestContext.run(
      { userId: session.userId, storyCorrelationId: prefix + (planned.brief.rankingKey ? '-jev' : '-standard') },
      () =>
        generateNarrationFromPlan(planned.plan, {
          ...planned,
          userId: session.userId,
          completeAudio: true,
          signal,
          language: planned.brief.constraints.language,
          narrationStyle: source.style,
          onTextReady: async () => {
            textAt = Date.now();
            check();
          },
        }),
    );
    check();
    if (!result.audioUrl) throw new ScoreError('audio');
    return { url: result.audioUrl, cached: result.cached, generation: textAt - start, tts: Date.now() - textAt };
  };
  const left = await render(source.standard);
  const right = await render(b.result);
  return labelPair(source.standard, b.result, left, right, b.rankingMs, b.cacheHit, randomInt(2 ** 32));
}

type Render = { url: string; cached: boolean; generation: number; tts: number };
export function labelPair(
  a: Planned,
  b: Planned,
  left: Render,
  right: Render,
  rankingMs: number,
  scoringCacheHit: boolean,
  seed: number,
): ListeningPair {
  const { answers, mapping } = blindPair(left.url, right.url, seed, ['standard', 'jev']);
  const standardIndex = mapping.A === 'standard' ? 0 : 1;
  const [first, second] = standardIndex === 0 ? [left, right] : [right, left];
  const x = a.plan.evidenceRefs,
    y = b.plan.evidenceRefs;
  const equal = (p: string[], q: string[]) => JSON.stringify(p) === JSON.stringify(q);
  return {
    id: randomUUID(),
    subject: a.plan.placeName,
    samples: [answers.A, answers.B],
    standardIndex,
    sameOrder: equal(x, y),
    sameSet: equal([...x].sort(), [...y].sort()),
    sameOpening: equal(x.slice(0, 2), y.slice(0, 2)),
    cacheHits: [first.cached, second.cached],
    generationMs: [first.generation, second.generation],
    ttsMs: [first.tts, second.tts],
    rankingMs,
    scoringCacheHit,
  };
}
