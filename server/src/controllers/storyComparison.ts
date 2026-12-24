import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { getSession } from '../services/driveSession';
import { changeTrial, gate, trialFor, trialStatus } from '../services/factRanking';
import { canPreview, listeningPair, voteOnPair } from '../services/listeningPair';
import { resetPreparationVariant } from '../services/storyPreparation';
import { ScoreError } from '../ai/jevFactScorer';

export async function storyComparison(req: AuthRequest, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const { sessionId, action, mode, revision } = req.body ?? {};
  const session = getSession(sessionId);
  const t = session && trialFor(session);
  if (!session || !t || session.userId !== req.user?.userId || req.body.sha !== process.env.GIT_SHA) {
    res.status(404).json({ error: 'Unavailable' });
    return;
  }
  if (action !== 'status' && (revision !== t.revision || t.parkedUntil <= Date.now())) {
    res.status(409).json({ error: 'Check current mode and stop safely' });
    return;
  }
  if (action === 'select') {
    if (mode !== 'standard' && mode !== 'jev') {
      res.sendStatus(400);
      return;
    }
    if (mode === 'jev' && gate()) {
      res.status(409).json({ error: 'Unavailable' });
      return;
    }
    if (t.selected !== mode) {
      // An explicit selection has already acquired the moment while finishing delivery.
      // Do not discard its response or mutate active playback.
      if (session.storyRequest && session.journeyState.getActiveMoment()) {
        res.status(409).json({ error: 'Story delivery in progress' });
        return;
      }
      changeTrial(session, t, mode);
      resetPreparationVariant(session);
    }
  } else if (action === 'vote') {
    const recorded = await voteOnPair(session, req.body.id, req.body.choice).catch(() => false);
    res.json({ recorded });
    return;
  } else if (action === 'pair') {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const pair = await listeningPair(session, controller.signal);
      if (!canPreview(session) || trialFor(session) !== t || t.revision !== revision)
        throw new ScoreError('ineligible');
      res.json({ pair });
    } catch (error) {
      if (!controller.signal.aborted) res.json({ reason: error instanceof ScoreError ? error.reason : 'audio' });
    }
    return;
  } else if (action !== 'status') {
    res.sendStatus(400);
    return;
  }
  const info = trialStatus(t);
  res.json({ ...info, audioAllowed: info.audioAllowed && canPreview(session) });
}
