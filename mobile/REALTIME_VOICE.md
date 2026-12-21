# M4 realtime voice: native development path

Realtime microphone streaming uses native modules: OpenAI uses
`react-native-webrtc`; Gemini uses native PCM capture/playout over a constrained
ephemeral WebSocket. Expo Go does not contain these modules, so M4 voice must be
tested with a development/native build.

## Internal audio-only pilot for issue #54

Use the dedicated `voice-pilot` profile through the approved main-only iOS dispatch. Match the app SHA, staging SHA, ordinary preview approval and separate `IOS_VOICE_PILOT_APPROVED_SHA`. The default preview remains off. Staging needs authenticated sessions, PostgreSQL, the existing server credential, the M4 override gate and an explicitly approved `M4_LIVE_SMOKE_USD` (default 0, ceiling 2). A smoke campaign restricts overrides to GPT-Live. Leave the default provider unchanged. A positive budget is not sufficient without the override gate.

Each launch checks model access before reserving $0.50 in the usage ledger under a transaction lock. No refunds on failed starts. At most four reservations per $2 within ledger retention. Disable the gate after the run. Five turns, 120 s maximum, 25 s local idle. Optional speech-wake standby after 8 s. Reservations bound admissions, not a vendor invoice. Reconcile the audio estimate and M3, search and TTS usage separately. [Official cost guide](https://developers.openai.com/api/docs/guides/voice-latency-cost).

While parked, sign in, use Walking mode with a current GPS fix and start a real story. Select GPT-Live in M4, then Talk. Ask about the current subject, its importance and a nearby place. Interrupt with a correction and request resume. Verify the exact audio position, guide, approved text, unchanged moment and no extra completion. Test permission denial, interruptions, movement, background and network loss. Use scripted inputs only. The optional local benchmark export includes test text. Product telemetry excludes transcripts, raw audio, GPS and credentials. See the M4 benchmark baseline for B1–B6.

## Physical iPhone API requirement

Metro tunnel only delivers JavaScript. It does **not** make the Hey City API
reachable.

A physical iPhone must never rely on the mobile fallback
`http://localhost:4000`: on the phone, `localhost` means the phone itself.

For PR #17 field testing, run the PR #17 backend separately from production and
point the development JS bundle at that backend.

### Local Mac branch backend

Use this when the Mac and iPhone are on the same reachable network.

1. On the Mac, from the PR #17 checkout, create/update `mobile/.env`:

```sh
EXPO_PUBLIC_API_URL=http://<MAC_LAN_IP>:4000
EXPO_PUBLIC_M4_NATIVE_BENCHMARK_ENABLED=true
EXPO_PUBLIC_GIT_SHA=$(git rev-parse HEAD)
```

Do not put OpenAI/Gemini keys in `mobile/.env`.

2. Start the PR #17 API on the Mac with its **server-side** development
credentials/config:

```sh
GIT_SHA=$(git rev-parse HEAD) \
M4_NATIVE_BENCHMARK_PROVIDER_OVERRIDE_ENABLED=true \
npm run dev:server
```

3. Verify from Safari on the iPhone:

```text
http://<MAC_LAN_IP>:4000/health
```

The response must identify `hey-city-api` and include capability
`m4_realtime_voice`. A production/main backend without that capability is not
compatible with the PR #17 benchmark client.

4. Start Metro:

```sh
npm run dev:mobile
```

Reload the development client. Changing `EXPO_PUBLIC_API_URL` in the Metro JS
environment normally needs a Metro restart/reload, not a new native build.

If local-LAN access is impossible, provision an isolated HTTPS staging backend
from the PR #17 branch. Do not replace the production deployment and do not
merge PR #17 merely to obtain backend access.

## Native build

For a local native build:

```sh
cd mobile
npx expo prebuild
npx expo run:ios --device
```

For a shared internal build:

```sh
cd mobile
npx eas build --profile development --platform ios
```

The native build is required after changes to native config/plugins such as
microphone permissions, WebRTC/AudioStudio/Audio API plugins, or the app display
name. Pure JS/UI/API URL changes can then be delivered through Metro reload.

No provider API key is stored in the application bundle. The authenticated
Hey City API creates a session-scoped connection: OpenAI uses a server-mediated
WebRTC SDP exchange and Gemini uses a single-use short-lived token. Provider
wire events stay inside transport codecs; only final normalized turns enter M3.

## B1-B6 field build

Set these non-secret build variables for the development profile:

```sh
EXPO_PUBLIC_M4_NATIVE_BENCHMARK_ENABLED=true
EXPO_PUBLIC_GIT_SHA=$(git rev-parse HEAD)
```

The in-app benchmark control selects `openai` or `gemini` before Talk and uses
the same M3 lifecycle for both. Close Talk after each repetition, select the
next B1-B6 scenario, then export the JSON artifact. Benchmark transcripts are
controlled test data stored only in that artifact; product `usage_events` keep
their existing transcript-free allow-list.
