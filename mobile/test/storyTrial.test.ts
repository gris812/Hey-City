import {
  acceptRevision,
  bindTrial,
  parked,
  trialHolding,
  trialPayload,
  updateTrialMotion,
  type TrialLink,
} from '../src/features/live/storyTrial';
let changes = 0;
function check(ok: boolean) {
  if (!ok) throw Error('Story trial lifecycle failed');
}
const a: TrialLink = {
  id: 'a',
  revision: 0,
  parkedUntil: 0,
  hold: false,
  busy: () => false,
  invalidate: () => changes++,
};
const cleanup = bindTrial(a);
check(!parked(a) && !trialHolding('a') && !('comparisonRevision' in trialPayload('a')));
updateTrialMotion('a', 0, Date.now(), 12);
check(parked(a));
check(acceptRevision(a, 1) && acceptRevision(a, 2) && !acceptRevision(a, 1) && changes === 2);
check(trialPayload('a').comparisonRevision === 2);
a.hold = true;
check(trialHolding('a') && !trialHolding('other'));
for (const speed of [null, -1, 21]) {
  updateTrialMotion('a', speed, Date.now(), 10);
  check(!parked(a));
}
updateTrialMotion('a', 0, Date.now() - 30000, 10);
check(!parked(a));
const b = { ...a, id: 'b', revision: 0, hold: false };
const unbind = bindTrial(b);
cleanup();
check(!trialHolding('a') && !acceptRevision(a, 3) && !('comparisonRevision' in trialPayload('b')));
check(acceptRevision(b, 1));
unbind();
check(!acceptRevision(b, 2) && !('comparisonRevision' in trialPayload('b')));
console.log('Comparison: stale A-B-A, account change, restart and parked-only controls passed');
