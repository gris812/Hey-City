import assert from 'node:assert/strict';
import { fieldEntities, randomEntities } from './narrativeBenchmark';
import { retrieveDiscoveryKnowledge } from '../src/services/discoveryKnowledge';
import { knowledgePolicy } from '../src/policies/knowledgePolicy';
import { verifiedItems } from '../src/services/evidence';
import { factBatch, decodeScores } from '../src/ai/jevFactScorer';
import { prepareNarrative } from '../src/services/narrativePlan';
import { factTrial } from '../src/config';

// A transparent fixture to exercise the ranking seam. NOT Jev predictions.
// No scorer credentials, text generation, TTS or Journey writes.
export function syntheticAnswer(body: string) {
  const { questions, state } = JSON.parse(body);
  const answers = Object.fromEntries(
    Object.keys(questions).map((key) => {
      const [id, axis] = key.split('_');
      const pattern: Record<string, RegExp> = {
        origin: /began|built|founde|created|purpose|established|originat/i,
        distinctive:
          /museum|emblem|exhibit|exhibition|photograph|depicts|display|filming|events|festival|named|collection/i,
        impact: /people|residents|community|workers|farmers|families|volunteers|visitors/i,
        filler: /parking|census|opening hours|exit number/i,
      };
      return [key, { type: 'score', score: pattern[axis].test(state[id]) ? 2 : 0 }];
    }),
  );
  return JSON.stringify({ model: factTrial.model, answers, usage: { input_tokens: 120, output_tokens: 40 } });
}
export async function benchmark() {
  knowledgePolicy.researchEnabled = false;
  const seed = 58116;
  const entities = [
    ...fieldEntities().filter(({ candidate: c }) =>
      /Heartland|Mojave River Valley|Topock Railroad|INFINITY|Siemens B45|Daggett|Newberry Springs/.test(c.name),
    ),
    ...randomEntities(seed, 5),
  ];
  let eligible = 0,
    changed = 0,
    opening = 0,
    differentSet = 0,
    same = 0;
  const times: number[] = [];
  for (const { candidate: c, group } of entities) {
    const data = await retrieveDiscoveryKnowledge(c);
    const e = data.evidence;
    const items = e ? verifiedItems(e) : [];
    if (!e || items.length < 3 || items.length > factTrial.maxClaims) {
      console.log(
        group,
        c.name,
        items.length,
        'BYPASS',
        data.attempts.map((x) => x.status),
      );
      continue;
    }
    let batch;
    try {
      batch = factBatch(e, items);
    } catch {
      console.log(c.name, 'BYPASS input bound');
      continue;
    }
    eligible++;
    const scoring = decodeScores(syntheticAnswer(batch.body), batch).ranking;
    const ids = (refs: string[]) => refs.map((id) => id.slice(0, 8));
    const results = new Map<string, string[]>();
    for (const guideId of ['dana', 'arthur'])
      for (const language of ['en', 'ru'])
        for (const mode of ['walking', 'vehicle'] as const) {
          const input: Parameters<typeof prepareNarrative>[0] = {
            poiId: e.subjectId,
            placeName: e.subjectName,
            guideId,
            mode,
            themeTags: ['mixed'],
            targetDurationSec: 30,
          };
          const options = { language, level: 'short' as const };
          const a = prepareNarrative(input, e, options);
          const start = performance.now();
          const b = prepareNarrative(input, e, { ...options, ranking: scoring });
          times.push(performance.now() - start);
          assert.deepEqual(a, prepareNarrative(input, e, options));
          assert.deepEqual(a.plan.safety, b.plan.safety);
          assert.equal(a.plan.targetDurationSec, b.plan.targetDurationSec);
          const x = a.plan.evidenceRefs,
            y = b.plan.evidenceRefs;
          assert(y.every((id) => items.some((i) => i.id === id)) && new Set(y).size === y.length);
          if (JSON.stringify(x) !== JSON.stringify(y)) changed++;
          else same++;
          if (JSON.stringify(x.slice(0, 2)) !== JSON.stringify(y.slice(0, 2))) opening++;
          if (JSON.stringify([...x].sort()) !== JSON.stringify([...y].sort())) differentSet++;
          const result = ids(x.slice(0, 2)).join(',') + ' -> ' + ids(y.slice(0, 2)).join(',');
          results.set(result, [...(results.get(result) ?? []), guideId + '-' + language + '-' + mode]);
        }
    console.log(group, c.name, items.length, [...results].map(([k, v]) => k + ' x' + v.length).join(' / '));
    if (group === 'regression') for (const i of items) console.log(i.id.slice(0, 8), i.claim.slice(0, 55));
  }
  console.log({
    seed,
    subjects: entities.length,
    eligible,
    cases: times.length,
    changed,
    opening,
    differentSet,
    same,
    mockWarmPlanMedianMs: times.sort((a, b) => a - b)[Math.floor(times.length / 2)],
    liveCalls: 0,
  });
}
if (require.main === module) void benchmark();
