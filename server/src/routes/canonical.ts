import { storyComparison } from '../controllers/storyComparison';
import { trialFor } from '../services/factRanking';
import { storyEvidenceRevision } from '../services/discoveryKnowledge';
import { selectStory, selectedStoryAvailability, StorySelectionError } from '../services/selectedStory';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireAuthOrGuest } from '../middleware/auth';
import type { AuthRequest } from '../middleware/auth';
import { getGuide } from '../services/guides';
import { getSession } from '../services/driveSession';
import { invalidateStoryPreparation } from '../services/storyPreparation';
import { recordNativeNarrativeEvent } from '../services/narrativeTelemetry';
import {
  canonicalStoryEnd,
  canonicalSessionContext,
  canonicalSessionEnd,
  getPoiCandidates,
  startSession,
} from '../controllers/drive';
import { generateNarration, generateVoiceSample } from '../controllers/narration';
import {
  conversationCancelHandler,
  conversationInterruptHandler,
  conversationResumeHandler,
  conversationTurnHandler,
} from '../controllers/conversation';
import {
  realtimeVoiceBargeInHandler,
  realtimeVoiceCloseHandler,
  realtimeVoiceConnectHandler,
  realtimeVoiceFallbackHandler,
  realtimeVoiceTurnHandler,
  realtimeVoiceUsageHandler,
} from '../controllers/realtimeVoice';

export const sessionsRouter = Router();
sessionsRouter.post('/story-comparison',rateLimit({windowMs:60000,limit:35,standardHeaders:true,legacyHeaders:false}),
  requireAuth,storyComparison);
sessionsRouter.post('/:sessionId/narrative-events', rateLimit({windowMs:60000,limit:60,standardHeaders:true,legacyHeaders:false,skip:()=>process.env.NODE_ENV==='test'}), requireAuthOrGuest, async (req:AuthRequest,res,next)=>{
  try {
    const status=await recordNativeNarrativeEvent(req.params.sessionId,req.user!.userId,req.body);
    res.status(status==='invalid'?400:status==='stale'?409:200).json({status});
  }catch(error){next(error);}
});
sessionsRouter.get('/:sessionId/objects/:poiId/availability', requireAuthOrGuest, async (req: AuthRequest, res, next) => {
  try { res.json(await selectedStoryAvailability(req.params.sessionId, req.user!.userId, req.params.poiId)); }
  catch (error) {
    if (error instanceof StorySelectionError) { res.status(error.status).json({ error: error.message }); return; }
    next(error);
  }
});
sessionsRouter.post('/:sessionId/select', rateLimit({ windowMs: 15 * 60 * 1000, limit: 200, standardHeaders: true, legacyHeaders: false, skip: () => process.env.NODE_ENV === 'test' }), requireAuthOrGuest, async (req: AuthRequest, res, next) => {
  const owned = getSession(req.params.sessionId);
  if (owned?.userId === req.user?.userId && owned && (trialFor(owned)?.revision ?? 0) !== (req.body.comparisonRevision ?? 0)) {
    res.status(409).json({error:'Story mode changed'}); return;
  }
  const requestId = req.body.clientRequestId;
  res.once('close', () => {
    if (res.writableEnded || typeof requestId !== 'string') return;
    const session = getSession(req.params.sessionId);
    if (session?.userId === req.user?.userId && session?.selectedRequestId === requestId) session?.storyRequest?.abort();
  });
  try { res.json(await selectStory(req.params.sessionId,req.user!.userId,String(req.body.poiId),req.body.level ?? 'short',req.body.language,req.body.clientRequestId,req.body.guideId)); }
  catch (error) {
    if (error instanceof StorySelectionError) {res.status(error.status).json({error:error.message, failureClass: error.failureClass,
      allowNewStoryAttempt: error.status === 503 && Boolean(error.failureClass) || undefined, ...(error.evidenceTtlMs ? { evidenceTtlMs: error.evidenceTtlMs, storyEvidenceRevision } : {})});return;}
    if (error instanceof Error && error.name === 'AbortError') {res.status(409).json({error:'Selection superseded'});return;}
    res.status(503).json({error:req.body.language === 'en' ? 'Story is temporarily unavailable. Try again.' : 'Рассказ временно недоступен. Попробуйте ещё раз.'});
  }
});
sessionsRouter.put('/:sessionId/guide', requireAuthOrGuest, async (req: AuthRequest, res, next) => {
  try {
    const session = getSession(req.params.sessionId);
    if (!session || session.userId !== req.user?.userId) { res.status(404).json({ error: 'Session not found' }); return; }
    const guide = await getGuide(String(req.body.guideId));
    if (!guide?.active) { res.status(400).json({ error: 'Guide is unavailable' }); return; }
    const nextLanguage = req.body.language === 'ru' || req.body.language === 'en' ? req.body.language : session.params.language;
    if (guide.id !== session.params.voiceId || nextLanguage !== session.params.language) {
      const reason = guide.id !== session.params.voiceId ? 'guide_changed' : 'language_changed';
      session.selectionRevision = (session.selectionRevision ?? 0) + 1;
      session.storyRequest?.abort();
      invalidateStoryPreparation(session);
      session.storyContinuation = undefined;
      // The delivered moment retains its original guide and ownership until completion.
      if (!session.journeyState?.getActiveMoment()) {
        session.conversationRuntime.abandonForContextChange();
        session.alreadyListening = false;
      }
      session.params.voiceId = guide.id;
      session.params.language = nextLanguage;
      await session.realtimeVoiceSession?.close(reason);
    }
    res.json({ ok: true });
  } catch (error) { next(error); }
});
sessionsRouter.use(requireAuth);
sessionsRouter.post('/start', startSession);
sessionsRouter.post('/:sessionId/context', canonicalSessionContext);
sessionsRouter.post('/:sessionId/conversation/interrupt', conversationInterruptHandler);
sessionsRouter.post('/:sessionId/conversation/turn', conversationTurnHandler);
sessionsRouter.post('/:sessionId/conversation/resume', conversationResumeHandler);
sessionsRouter.post('/:sessionId/conversation/cancel', conversationCancelHandler);
sessionsRouter.post('/:sessionId/realtime-voice/connect', realtimeVoiceConnectHandler);
sessionsRouter.post('/:sessionId/realtime-voice/turn', realtimeVoiceTurnHandler);
sessionsRouter.post('/:sessionId/realtime-voice/barge-in', realtimeVoiceBargeInHandler);
sessionsRouter.post('/:sessionId/realtime-voice/close', realtimeVoiceCloseHandler);
sessionsRouter.post('/:sessionId/realtime-voice/fallback', realtimeVoiceFallbackHandler);
sessionsRouter.post('/:sessionId/realtime-voice/usage', realtimeVoiceUsageHandler);
sessionsRouter.post('/:sessionId/story/end', canonicalStoryEnd);
sessionsRouter.post('/:sessionId/end', canonicalSessionEnd);

export const discoveryRouter = Router();
discoveryRouter.use(requireAuth);
discoveryRouter.post('/active-poi', getPoiCandidates);

export const storiesRouter = Router();
storiesRouter.post('/voice-sample', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
}), requireAuthOrGuest, generateVoiceSample);
storiesRouter.use(requireAuth);
storiesRouter.post('/generate', generateNarration);

export const poisRouter = Router();
poisRouter.use(requireAuth);
poisRouter.get('/nearby', (req, res, next) => {
  req.body = {
    lat: Number(req.query.lat),
    lng: Number(req.query.lng),
    heading: Number(req.query.heading ?? 0),
    speed: Number(req.query.speed ?? 40),
    themeTags:
      typeof req.query.theme === 'string' && req.query.theme.length > 0
        ? [req.query.theme]
        : ['mixed'],
  };
  void getPoiCandidates(req, res).catch(next);
});
