# Glance — Telegram at a glance, on Even G2 glasses

Heads Up: Even Realities Hackathon 2026 (built after the Nov 23 kickoff).
Main track: Messaging & News · Second track: Crypto & DeFi (watchbot) · Best Telegram Integration candidate.

## Concept
Glance filters Telegram instead of forwarding it. Only messages from VIP chats, people, and
keywords reach your G2, one card per message. Gestures: tap = skip/send, double-tap = suggested
reply (written by Gemini, NVIDIA AI as fallback), hold = voice reply (G2 mic PCM -> WAV -> STT -> confirm -> send), swipe up = contextual
smart action (schedule -> reminder, link -> 3-point summary written by Gemini or the NVIDIA fallback), swipe down = channel digest.

What Glance adds beyond a general assistant such as Even AI: a Telegram-specific filter (only your VIP people, chats and keywords) with a read-and-write loop, where every suggested or spoken reply is confirmed on the glasses before anything sends.

## How to connect (as it works today)
1. Run the Glance backend (`node server.mjs`) with a Telegram bot token (`BOT_TOKEN`). `GEMINI_API_KEY` is optional (an `NVIDIA_API_KEY` can act as fallback); without any AI key you get labeled template replies.
2. Open the app on the glasses (the packaged .ehpk from GitHub Releases) or in the Even Hub simulator, pointed at the backend with the `?api=` URL.
3. In Telegram, open @GlanceG2_bot and press Start. The bot answers with a short walkthrough.
4. Send the bot a direct message, or forward it any message. It shows up as a card on the glasses.
5. Double-tap for a suggested reply, hold for a voice reply, then confirm on the glasses. A reply to a DM lands back in that DM. A reply to a forwarded card goes to your bot DM, not the original chat.
Full inbox sync needs the Telegram user API and is on the roadmap, not claimed here.

## Architecture
```
G2 <--BLE--> Even Hub app (WebView) --> this plugin (Vite + TS + even_hub_sdk 0.0.16)
                                          |
                                    ?api=http://server:8787   (optional; local mock by default)
                                          |
                                   server.mjs (node, zero dependencies)
                                     - BOT_TOKEN       -> Telegram Bot API (bot DMs -> queue, replies -> sendMessage)
                                     - GEMINI_API_KEY  -> /api/stt transcription, /api/draft suggested reply,
                                                          /api/summary link summary (free tier)
                                       without a key: STT is a mock, /api/draft returns a fixed template
                                       (labeled "Template reply" on the glasses), /api/summary says unavailable
```
API keys never live in the glasses plugin (hackathon rule). Message contents are in-memory only.

## Run
```
npm install
node server.mjs &                 # optional; mock-over-HTTP
npm run dev
npx evenhub-simulator 'http://localhost:5173/?api=http://127.0.0.1:8787'
```
Automated end-to-end test (simulator + backend + every gesture, screenshots to shots/):
`./run-sim-test.sh` — on headless Linux needs Xvfb + webkit2gtk-4.1 + proot (see script).
App language: English (default); `?lang=id` switches the UI strings to Indonesian.

## Display UX (576x288 green monochrome, font fixed by hardware)
Hierarchy via brightness levels 0-4: content brightest, header mid, gesture hints dim.
Full state coverage: queue, confirm (with original-message quote), voice recording, smart
action, digest (with loading), empty, and send-error (retry without losing the draft).

## Privacy & safety
- Message contents are never persisted (backend memory only). With a Gemini key set, the message text
  you act on (and a linked page, for summaries) is sent to Google's Gemini API to write the reply or summary.
- Watchbot is read-only: "not financial advice".
- Every reply from the glasses (suggested or voice) ALWAYS passes a confirmation screen before sending.

## What is AI and what is not, honestly
- Suggested reply (double-tap): a real Gemini call (`POST /api/draft`, model `gemini-3.8-flash` with fallbacks). If the backend has no key or Gemini fails, you get a fixed template, labeled as such on the glasses.
- Link summary (swipe up on a message with a link): the backend fetches the page and Gemini writes 3 points (`POST /api/summary`). Without a key it says the summary is unavailable. It never invents one.
- Voice reply: Gemini or local Whisper speech-to-text of the G2 microphone audio.
- Reminder offer: rule-based time/day detection, not AI.
- Watchbot detail: shows the alert text as received, plus a not-financial-advice line. No numbers are added.

## Telegram coverage, honestly
The Bot API cannot read a user's inbox. What reaches the glasses today:
- direct DMs to @GlanceG2_bot (full round-trip: reply from the glasses lands back in that DM)
- any message you forward to the bot (shown with the original author, labeled "Forwarded";
  a reply to a forwarded card goes back to your bot DM, not the original chat)
Full inbox sync needs the Telegram user API and is on the roadmap, not claimed here.

Guided onboarding: the bot answers /start and /help with a short walkthrough (send or
forward a message -> it lands on the glasses; gestures; honest notes about forwarding and
privacy), so a first-time user is never dropped into silence.

Digest is real output, not a mockup. In live mode /api/digest summarizes what actually
arrived this session, grouped by chat, e.g.:
```
{"lines":["Product Team: 3 messages this session","Forwarded: 1 message this session"],"mode":"telegram"}
```
In demo mode (no BOT_TOKEN) the endpoint returns sample lines and says so:
```
{"lines":["Crypto News ID (14 msgs): sideways market, no major news; L2 gas down.", ...],"mode":"mock"}
```

## Status
Submitted to the hackathon (build 52017, under review; edits closed Nov 30, 03:59 WITA).
- Build page: https://dorahacks.io/buidl/52017
- Demo video (2:18, official simulator, real Gemini suggested reply + link summary): https://youtu.be/zkHX0z7nJGA
- Landing: https://glance-g2.pages.dev/
- Packaged app (.ehpk): see GitHub Releases
Tested on the official simulator 0.9.5 via its automation API: queue, draft replies,
voice -> STT -> send (HTTP end-to-end), smart actions, digest, error path. Zero console errors.
Backend endpoint suite: `node test-backend.mjs` (36 checks, no keys needed). See TESTING.md.

## Feature requests (APIs we used)

Things the APIs behind Glance are missing, passed on to their teams as the hackathon invites:

1. Even Hub SDK: a built-in speech-to-text option. Today the SDK gives raw microphone audio and every app must run its own STT server for voice replies.
2. Even Hub SDK: a way to show a short, user-approved alert while another app is in the foreground. A message that matters can currently only be seen when the user opens the app.
3. Even Hub SDK: a supported sign-in flow for web apps (Google sign-in does not work inside the WebView), for example a built-in pairing-code helper.
4. Even Hub simulator: scripted microphone input, so voice flows can be tested end to end without glasses.
5. Telegram Bot API: a read-only scope for a user's own chats. Bots only see direct messages and forwards, so full inbox filtering needs the Telegram user API, which Glance does not use.


## AI providers, cache and rate limit (backend)
- `GEMINI_API_KEY` (free tier) is tried first, rolling across models (each call times out after 5 s, `GEMINI_TIMEOUT_MS`; a model that times out or is overloaded is skipped for 60 s). `NVIDIA_API_KEY` (free build.nvidia.com key) is an optional fallback, rolling across `NVIDIA_MODELS`.
- Answers for `/api/draft` and `/api/summary` are cached for 1 hour; a limiter keeps Gemini calls under `GEMINI_PER_MIN` (default 4) per minute.
- Labels stay honest: no provider available gives a labeled template (draft) or "unavailable" (summary). Never a fake AI answer.
