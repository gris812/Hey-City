import type { FactMode, FactReason, FactStatus } from '@heycity/shared';
import { factTrial as cfg, server, aiRouting, openai, privacy } from '../config';
import { digest, factBatch, requestScores, ScoreError } from '../ai/jevFactScorer';
import type { ClaimRanking } from '../policies/narrativeDepthPolicy';
import type { DriveSession } from './driveSession';
import type { prepareNarrative } from './narrativePlan';
import { transaction } from './database';
import { requestContext } from './requestContext';
import { recordUsage } from './usage';

export type Planned = ReturnType<typeof prepareNarrative>;
export type Planner = (ranking?: ClaimRanking) => Planned;
export type FrozenStory = { standard: Planned; plan: Planner; style: string };
export type Trial = {
  selected: FactMode;
  revision: number;
  parkedUntil: number;
  lastFix?: number;
  last?: FrozenStory;
  lastResult?: { effective: FactMode; reason?: FactReason; rankingMs: number; cacheHit: boolean };
  hits: number;
  bypasses: number;
  fallbacks: number;
};
const trials = new WeakMap<DriveSession, Trial>();
const sources = new WeakMap<Planned, FrozenStory>();
export function authorized(session: DriveSession) {
  return (
    server.nodeEnv === 'staging' &&
    !!cfg.testerId &&
    session.userId === cfg.testerId &&
    !session.userId.startsWith('guest_')
  );
}
export function startTrial(session: DriveSession, sha: unknown) {
  if (trials.delete(session)) session.selectionRevision = (session.selectionRevision ?? 0) + 1;
  if (authorized(session) && typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) && sha === process.env.GIT_SHA)
    trials.set(session, { selected: 'standard', revision: 0, parkedUntil: 0, hits: 0, bypasses: 0, fallbacks: 0 });
}
export function trialFor(session: DriveSession) {
  return authorized(session) ? trials.get(session) : undefined;
}
export function observeStop(session: DriveSession, speed: number, at: number, accuracy?: number) {
  const trial = trialFor(session);
  if (!trial || (trial.lastFix != null && at < trial.lastFix)) return;
  if (Number.isFinite(at) && at <= Date.now()) trial.lastFix = at;
  trial.parkedUntil =
    speed >= 0 &&
    speed <= cfg.parkedSpeedKmh &&
    accuracy != null &&
    accuracy > 0 &&
    accuracy <= cfg.maxAccuracyM &&
    at <= Date.now()
      ? at + cfg.maxFixMs
      : 0;
}
export function gate(): FactReason | undefined {
  if (server.nodeEnv !== 'staging' || !cfg.enabled) return 'off';
  if (!cfg.apiKey) return 'credentials';
  if (!(cfg.expiresAt > Date.now() && cfg.expiresAt <= Date.now() + privacy.usageRetentionDays * 86400000))
    return 'expired';
  if (limit() < 1) return 'budget';
}
function limit() {
  return Math.min(cfg.requests, Math.floor((cfg.budgetUsd * 1e6) / (cfg.contextTokens * cfg.ratePerMillion)));
}
export function trialStatus(t: Trial): FactStatus {
  const reason = gate();
  const last = t.lastResult;
  return {
    revision: t.revision,
    selected: t.selected,
    effective: reason ? 'standard' : (last?.effective ?? 'standard'),
    reason: reason ?? last?.reason ?? (t.selected === 'jev' && !last ? 'pending' : undefined),
    enabled: !reason,
    parked: t.parkedUntil > Date.now(),
    lastSubject: t.last?.standard.plan.placeName,
    audioAllowed: !reason && cfg.pairs > 0 && !!t.last,
    hits: t.hits,
    bypasses: t.bypasses,
    fallbacks: t.fallbacks,
    cacheHit: last?.cacheHit,
    rankingMs: last?.rankingMs,
  };
}
export function trialKey(session: DriveSession) {
  const t = trialFor(session);
  return t && [t.revision, t.selected, t.selected === 'jev' ? (gate() ?? cfg.revision) : ''];
}
export function changeTrial(session: DriveSession, t: Trial, mode: FactMode) {
  if (t.selected === mode) return;
  t.revision++;
  t.selected = mode;
  t.lastResult = undefined;
  session.selectionRevision = (session.selectionRevision ?? 0) + 1;
  session.storyRequest?.abort();
}

// A reservation persists through errors and API restarts. An audio pair requires
// its own explicit cap, even when the scoring request was already cached.
export async function reserveTrial(kind: 'score' | 'pair') {
  const operation = 'fact_trial_58_' + kind;
  await transaction(async (run) => {
    await run("SELECT pg_advisory_xact_lock(hashtext('fact_trial_58'))");
    const [count] = await run<{ n: string }>('SELECT count(*) AS n FROM usage_events WHERE operation=$1', [
      operation,
    ]);
    if (gate() || Number(count.n) >= (kind === 'pair' ? cfg.pairs : limit())) throw new ScoreError('budget');
    await run("INSERT INTO usage_events(category,operation) VALUES ('product',$1)", [operation]);
  }).catch(() => {
    throw new ScoreError('budget');
  });
}

type Entry = { expires: number; ready?: boolean; revision: number; work: Promise<ClaimRanking> };
export class FactRanker {
  private entries = new Map<string, Entry>();
  private blockedUntil = 0;
  constructor(
    private readonly reserve = reserveTrial,
    private readonly score = requestScores,
  ) {}

  async rank(session: DriveSession, source: FrozenStory, pair = false, background = false) {
    const t = trialFor(session);
    const { standard, plan } = source;
    const revision = t?.revision;
    const start = Date.now();
    const current = () => t && trialFor(session) === t && t.revision === revision;
    function finish(result: Planned, reason?: FactReason, cacheHit = false) {
      const effective: FactMode = result.brief.rankingKey ? 'jev' : 'standard';
      const rankingMs = Date.now() - start;
      if (t && current()) {
        const outcome =
          effective === 'jev'
            ? 'hits'
            : !reason || ['sparse', 'ineligible', 'continuation'].includes(reason)
              ? 'bypasses'
              : 'fallbacks';
        t[outcome]++;
        if (!background && !pair) t.lastResult = { effective, reason, cacheHit, rankingMs };
        void recordUsage({
          anonymous: true,
          category: 'product',
          operation: 'fact_ranking',
          metadata: {
            rankingCorrelationId: requestContext.getStore()?.storyCorrelationId,
            outcome,
            reason,
            rankingMs,
            cacheHit,
            pair,
            background,
            selected: pair ? 'jev' : t.selected,
            policy: cfg.revision,
            sourceSha: process.env.GIT_SHA,
            mode: standard.plan.mode,
            level: standard.plan.level,
          },
        }).catch(() => {});
        if (!pair && !background && !standard.brief.continuation) sources.set(result, source);
      }
      return { result, reason, cacheHit, rankingMs };
    }
    if (!t || (!pair && t.selected === 'standard')) return finish(standard);
    if (standard.brief.continuation) return finish(standard, 'continuation');
    const disabled = gate();
    if (disabled) return finish(standard, disabled);
    const { evidence, journey } = standard.brief;
    const used = new Set(journey?.usedEvidenceRefs);
    // A replay with no unused options, or an explicit replay that would mix
    // exclusions and used facts, stays on its original deterministic plan.
    if (standard.brief.selectedEvidenceRefs.some((id) => used.has(id))) return finish(standard, 'ineligible');
    try {
      const batch = factBatch(
        evidence,
        evidence.items.filter((x) => !used.has(x.id)),
      );
      const key = digest([session.id, batch.key]);
      let entry = this.entries.get(key);
      const cached = !!entry && entry.expires > Date.now() && (!!entry.ready || entry.revision === revision);
      if (!entry || !cached) {
        if (this.blockedUntil > Date.now()) return finish(standard, 'backoff');
        if (this.entries.size >= cfg.cacheEntries) this.entries.delete(this.entries.keys().next().value!);
        entry = {
          revision: t.revision,
          expires: Date.now() + cfg.cacheMs,
          work: this.getScores(batch, () => !!current()),
        };
        this.entries.set(key, entry);
        const captured = entry;
        void entry.work.then(
          () => {
            captured.ready = true;
          },
          (err) => {
            if (this.entries.get(key) === captured) this.entries.delete(key);
            if (current() && err?.reason !== 'off') this.blockedUntil = Date.now() + cfg.backoffMs;
          },
        );
      }
      const ranking = await entry.work;
      if (!current() || gate()) return finish(standard, gate() ?? 'off');
      const result = plan({
        ...ranking,
        key: digest([ranking.key, aiRouting.primaryProvider, openai.textModel, aiRouting.promptVersion]),
      });
      if (
        result.plan.targetDurationSec !== standard.plan.targetDurationSec ||
        result.plan.evidenceRefs.length !== standard.plan.evidenceRefs.length ||
        result.plan.evidenceRefs.some((id) => used.has(id) || !ranking.scores.has(id))
      )
        return finish(standard, 'ineligible');
      return finish(result, undefined, cached);
    } catch (error) {
      return finish(standard, error instanceof ScoreError ? error.reason : 'provider');
    }
  }

  private async getScores(batch: ReturnType<typeof factBatch>, current: () => boolean) {
    const controller = new AbortController();
    const signal = controller.signal;
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    const work = async () => {
      await this.reserve('score');
      if (signal.aborted || !current() || gate()) throw new ScoreError('off');
      const { ranking, input, output } = await this.score(batch, signal);
      const rate = Date.now() < cfg.introEnd ? cfg.introRate : cfg.ratePerMillion;
      void recordUsage({
        anonymous: true,
        category: 'ai',
        operation: 'jev_fact_scoring',
        inputTokens: input,
        outputTokens: output,
        estimatedCostUsd: (input * rate) / 1e6,
        metadata: { model: cfg.model, policy: cfg.revision, rate },
      }).catch(() => {});
      return ranking;
    };
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(new ScoreError('timeout')), { once: true }),
        ),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
export const factRanker = new FactRanker();
export async function planStory(session: DriveSession, plan: Planner, style: string, background = false) {
  const standard = plan();
  if (!trialFor(session)) return standard;
  return (await factRanker.rank(session, { standard, plan, style }, false, background)).result;
}
export function rememberStory(session: DriveSession, result: Planned) {
  const t = trialFor(session),
    source = sources.get(result);
  if (t && source) t.last = source;
}
