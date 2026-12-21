import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

async function run(): Promise<void> {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';

  const { createApp } = await import('../src/app');
  const listener = createApp().listen(0);

  try {
    const port = (listener.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/stories/voice-sample`;

    const anonymous = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voiceId: 'not-a-guide', lang: 'en' }),
    });
    assert.equal(anonymous.status, 401, 'voice preview still requires app identity or guest identity');

    const guest = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hey-city-guest-id': 'guest_test_abcdefg',
      },
      body: JSON.stringify({ voiceId: 'not-a-guide', lang: 'en' }),
    });
    assert.equal(guest.status, 400, 'guest identity reaches the bounded voice-sample controller');
    assert.equal(
      (await guest.json() as { error?: string }).error,
      'Guide is unavailable',
      'invalid guide is rejected before any TTS provider call',
    );

    for (const voiceId of ['dana', 'arthur'] as const) {
      for (const lang of ['en', 'ru'] as const) {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-hey-city-guest-id': 'guest_test_abcdefg',
          },
          body: JSON.stringify({ voiceId, lang }),
        });
        assert.equal(response.status, 200, `${voiceId}/${lang} guest preview should succeed in deterministic test mode`);
        const payload = await response.json() as { transcriptText: string; audioUrl: string };
        assert.ok(payload.transcriptText.length > 8, `${voiceId}/${lang} has a localized greeting`);
        assert.ok(payload.audioUrl.includes('/tts/'), `${voiceId}/${lang} returns a test audio URL`);
      }
    }

    const compare = async (voiceId:string,comparison:string,lang:string) => fetch(url, {
      method:'POST', headers:{'content-type':'application/json','x-hey-city-guest-id':'guest_test_abcdefg'},
      body:JSON.stringify({voiceId,comparison,lang,text:'unsafe arbitrary input'}),
    });
    assert.equal((await compare('dana','unknown','en')).status,400);
    for (const lang of ['ru','en']) {
      const samples = [];
      for (const guide of ['dana','arthur']) for (const variant of ['current','alternative']) {
        const response = await compare(guide,variant,lang);
        assert.equal(response.status,200);
        samples.push(await response.json() as {audioUrl:string;transcriptText:string});
      }
      assert.equal(new Set(samples.map(s=>s.transcriptText)).size,1);
      assert.equal(new Set(samples.map(s=>s.audioUrl)).size,4);
      assert(!samples[0].transcriptText.includes('unsafe'));
      const repeat = await compare('dana','alternative',lang);
      assert.deepEqual(await repeat.json(),samples[1]);
    }
    console.log('voiceSampleAccess tests passed');
  } finally {
    listener.close();
  }
}

void run();
