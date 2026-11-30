// Glance backend. No dependencies (node >= 18).
// Modes:
//   default            mock data (demo / simulator testing)
//   BOT_TOKEN=xxx      live Telegram Bot API: DMs to the bot become queue items,
//                      replies from glasses are sent back via sendMessage.
//   GEMINI_API_KEY=xx  /api/stt transcribes real WAV via Gemini (free tier);
//                      /api/draft writes a suggested reply with Gemini;
//                      /api/summary summarizes a link with Gemini
//   WHISPER=1          /api/stt transcribes locally via faster-whisper (stt.py)
//   SAMPLE_WAV=path    demo mode: transcribe this file instead of the posted audio
//                      (the headless simulator has no microphone; the STT pipeline
//                      itself is real)
//   without any of these, /api/stt returns a mock transcript.
// Privacy: message contents are kept in memory only, never written to disk.
import http from 'node:http'
import { execFile } from 'node:child_process'
import { writeFile, unlink } from 'node:fs/promises'

const PORT = process.env.PORT || 8787
const BOT_TOKEN = process.env.BOT_TOKEN || ''
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || ''
const WHISPER = process.env.WHISPER === '1'
const SAMPLE_WAV = process.env.SAMPLE_WAV || ''
const NVIDIA_URL = process.env.NVIDIA_URL || 'https://integrate.api.nvidia.com/v1/chat/completions'
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || ''
// Rolling list: the NIM free catalog changes, so try each model in order until one answers.
const NVIDIA_MODELS = (process.env.NVIDIA_MODELS || 'nvidia/nemotron-3.5-bolt-e4b,poolside/laguna-xs-2.1,nvidia/nemotron-3-ultra-550b-a55b').split(',')
const NVIDIA_PER_MIN = Number(process.env.NVIDIA_PER_MIN || 20)
const GEMINI_BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta'
const GEMINI_PER_MIN = Number(process.env.GEMINI_PER_MIN || 4) // stay under the free-tier per-minute limit
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash'

const mockMessages = [
  { id: 'm1', sender: 'Dina', chat: 'Family', time: '20:12', vip: true, kind: 'group',
    body: 'Lunch at Mom\'s tomorrow at 12 still on? I\'m bringing cake.', draftReply: 'Yes, I\'ll be there before 12.' },
  { id: 'm2', sender: 'Rafi (PM)', chat: 'Product Team', time: '20:05', vip: true, kind: 'group',
    body: 'Fixed the iOS build that was crashing. Please check TestFlight tonight.', draftReply: 'On it, I\'ll check TestFlight tonight.' },
  { id: 'm3', sender: 'Watchbot', chat: 'Alerts', time: '19:58', vip: false, kind: 'watchbot',
    body: 'Polymarket: "BTC above 100k by end of 2026" up to 62% (+5 in 2h). 24h volume: $1.2M.' },
  { id: 'm4', sender: 'Mr. Herman', chat: 'DM', time: '19:40', vip: true, kind: 'dm',
    body: 'The revised contract is in your email. Let me know if anything needs changing.', draftReply: 'Got it, I\'ll review and let you know.' },
  { id: 'm5', sender: 'Crypto News ID', chat: 'Channel', time: '19:22', vip: false, kind: 'channel',
    body: 'Evening brief: funding rates normal, BTC dominance stable, L2 gas fees down this week.' },
  { id: 'm6', sender: 'Builder Community', chat: 'Links', time: '19:10', vip: true, kind: 'group',
    body: 'Good read on smart glasses: https://en.wikipedia.org/wiki/Smart_glasses' },
]
const mockDigest = [
  'Crypto News ID (14 msgs): sideways market, no major news; L2 gas down.',
  'Builder Community (31 msgs): this week\'s hackathon talk, 2 tutorial links.',
  'Product Team (9 msgs): iOS crash fix merged, release tomorrow.',
]

// /start and /help onboarding reply: a guided first run, honest about scope.
const welcomeText = [
  'Welcome to Glance - Telegram at a glance on Even G2 glasses.',
  '',
  'How it works:',
  '1. Send or forward any message to this bot; it appears on your glasses as a VIP card.',
  '2. On the glasses: tap to skip, double-tap to reply with the suggested draft, hold to reply by voice.',
  '3. Swipe for smart actions (reminders) and the channel digest.',
  '',
  'Honest notes:',
  '- A forwarded message shows its original author and is labeled Forwarded; a reply to it comes back to this chat, not the original one.',
  '- Message contents live in memory only and are never stored.',
  '',
  'Try it now: forward any message to me.',
].join('\n')

const TEMPLATE_DRAFT = 'Got it, I will get back to you in a bit.'

// live telegram state (in-memory only)
const liveQueue = []           // GlanceMessage items from Telegram
const byId = new Map()         // id -> {chatId}
let tgOffset = 0
let tgMe = null

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  })
  const j = await r.json()
  if (!j.ok) throw new Error(`telegram ${method}: ${j.description}`)
  return j.result
}

// Original author of a forwarded message (Bot API forward_origin, legacy fields as fallback).
// Returns null for direct messages.
function forwardedFrom(msg) {
  const fo = msg.forward_origin
  if (fo) {
    if (fo.type === 'hidden_user') return fo.sender_user_name || 'Hidden user'
    if (fo.type === 'user' && fo.sender_user) return [fo.sender_user.first_name, fo.sender_user.last_name].filter(Boolean).join(' ') || null
    if (fo.type === 'chat' && fo.sender_chat) return fo.sender_chat.title || null
    if (fo.type === 'channel' && fo.chat) return fo.chat.title || null
    return 'Unknown'
  }
  if (msg.forward_sender_name) return msg.forward_sender_name
  if (msg.forward_from) return [msg.forward_from.first_name, msg.forward_from.last_name].filter(Boolean).join(' ') || null
  if (msg.forward_from_chat) return msg.forward_from_chat.title || null
  return null
}

function toGlance(msg) {
  const from = msg.from || {}
  let sender = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || 'Unknown'
  let chat = msg.chat.type === 'private' ? 'DM' : (msg.chat.title || msg.chat.type)
  // Forwarded message: show the original author. The Bot API cannot read the user's
  // inbox, so forwarding a message to the bot is how any chat reaches the glasses.
  // Note: a reply to a forwarded card goes back to the bot DM, not the original chat.
  const fwd = forwardedFrom(msg)
  if (fwd) { sender = fwd; chat = 'Forwarded' }
  const t = new Date((msg.date || Date.now() / 1000) * 1000)
  const id = `tg-${msg.message_id}`
  byId.set(id, msg.chat.id)
  return {
    id, sender, chat,
    time: t.toTimeString().slice(0, 5), vip: true, kind: msg.chat.type === 'private' ? 'dm' : 'group',
    body: String(msg.text || '').slice(0, 300),
    draftReply: TEMPLATE_DRAFT,
  }
}

async function telegramLoop() {
  tgMe = await tg('getMe')
  console.log('telegram bot live as @' + tgMe.username)
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset: tgOffset, timeout: 25 })
      for (const u of updates) {
        tgOffset = u.update_id + 1
        if (u.message && typeof u.message.text === 'string' && (u.message.text.startsWith('/start') || u.message.text.startsWith('/help'))) {
          tg('sendMessage', { chat_id: u.message.chat.id, text: welcomeText })
            .catch(e => console.error('welcome send:', e.message))
        } else if (u.message && u.message.text && !u.message.text.startsWith('/')) {
          liveQueue.push(toGlance(u.message))
          if (liveQueue.length > 20) liveQueue.shift()
        }
      }
    } catch (e) { console.error('telegram poll:', e.message); await new Promise(r => setTimeout(r, 5000)) }
  }
}

async function sttGemini(wav) {
  if (!(await geminiSlot())) throw new Error('gemini: busy (rate limit)')
  const r = await fetch(`${GEMINI_BASE}/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [
        { inline_data: { mime_type: 'audio/wav', data: Buffer.from(wav).toString('base64') } },
        { text: 'Transcribe this speech. Reply with ONLY the transcript text, no quotes.' },
      ] }],
    }),
  })
  const j = await r.json()
  const text = j?.candidates?.[0]?.content?.parts?.[0]?.text
  if (!text) throw new Error('gemini: no transcript')
  return text.trim()
}


// Gentle limiter: at most `perMin` calls per rolling minute; waits briefly for a slot, else reports busy.
function makeLimiter(perMin) {
  const calls = []
  return async function slot(maxWaitMs = 6000) {
    const start = Date.now()
    for (;;) {
      const now = Date.now()
      while (calls.length && now - calls[0] > 60000) calls.shift()
      if (calls.length < perMin) { calls.push(now); return true }
      const wait = 60000 - (now - calls[0]) + 50
      if (now - start + wait > maxWaitMs) return false
      await new Promise(res => setTimeout(res, wait))
    }
  }
}
const geminiSlot = makeLimiter(GEMINI_PER_MIN)
const nvidiaSlot = makeLimiter(NVIDIA_PER_MIN)

// Small TTL cache + in-flight dedupe so repeated taps never spend extra free-tier calls.
const cache = new Map(), inflight = new Map()
const CACHE_TTL = 60 * 60 * 1000
async function cached(key, fn) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL) return { ...hit.v, cached: true }
  if (inflight.has(key)) return inflight.get(key)
  const p = fn().then(v => { if (v.source !== 'template' && v.source !== 'unavailable') { cache.set(key, { at: Date.now(), v }); if (cache.size > 200) cache.delete(cache.keys().next().value) } return v }).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

// Calls Gemini; rolls across models, retries on overload.
// A model that times out or is overloaded is skipped for a minute, so one slow model costs one wait, not one per tap.
const modelDownUntil = new Map()
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 5000)
async function gemini(parts, maxTokens = 200) {
  const all = [GEMINI_MODEL, 'gemini-3-flash-preview', 'gemini-flash-latest']
  const up = all.filter(m => (modelDownUntil.get(m) || 0) < Date.now())
  const models = up.length ? up : all
  let lastErr = 'empty response'
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await geminiSlot())) throw new Error('gemini: busy (rate limit)')
      let r
      try { r = await fetch(`${GEMINI_BASE}/models/${model}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { maxOutputTokens: maxTokens + 700 } }), // headroom: Gemini 3 models spend tokens on thinking
      }) } catch (e) { lastErr = e.message; modelDownUntil.set(model, Date.now() + 60000); break }
      const j = await r.json().catch(() => ({}))
      const text = j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim()
      if (text) return text
      lastErr = j?.error?.message || 'empty response'
      if (r.status !== 503 && r.status !== 429) break
      if (r.status === 503) { modelDownUntil.set(model, Date.now() + 60000); break }
      await new Promise(res => setTimeout(res, 800 * (attempt + 1)))
    }
  }
  throw new Error('gemini: ' + lastErr)
}

// Free NVIDIA NIM fallback (OpenAI-compatible endpoint). Only used when Gemini fails or is busy.
async function nvidia(prompt, maxTokens = 200) {
  if (!NVIDIA_API_KEY) throw new Error('nvidia: no key')
  let lastErr = 'empty response'
  for (const model of NVIDIA_MODELS) {
    if (!(await nvidiaSlot())) { lastErr = 'busy (rate limit)'; break }
    try {
      const r = await fetch(NVIDIA_URL, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + NVIDIA_API_KEY },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, temperature: 0.4 }),
      })
      const j = await r.json().catch(() => ({}))
      const text = j?.choices?.[0]?.message?.content?.trim()
      if (text) return text
      lastErr = j?.error?.message || j?.detail || String(r.status)
    } catch (e) { lastErr = e.message }
  }
  throw new Error('nvidia: ' + lastErr)
}

// Provider chain: Gemini first, then NVIDIA. Returns { text, source }.
async function llm(prompt, maxTokens) {
  if (GEMINI_API_KEY) {
    try { return { text: await gemini([{ text: prompt }], maxTokens), source: 'gemini' } }
    catch (e) { console.error(e.message) }
  }
  if (NVIDIA_API_KEY) return { text: await nvidia(prompt, maxTokens), source: 'nvidia' }
  throw new Error('no AI provider available')
}
const hasAI = () => !!(GEMINI_API_KEY || NVIDIA_API_KEY)

// Suggested reply: real Gemini call when a key is set; otherwise a fixed template, flagged as such.
async function draftReply({ sender, chat, body }) {
  if (!hasAI()) return { text: TEMPLATE_DRAFT, source: 'template' }
  const prompt =
    'You write a short reply (max 20 words, same language as the message, plain text, no quotes) that the user could send to this chat message. ' +
    'Do not promise anything specific the message does not ask for.\n\n' +
    `From: ${String(sender).slice(0, 60)} (${String(chat).slice(0, 60)})\nMessage: ${String(body).slice(0, 500)}`
  return cached('d:' + prompt, async () => {
    const r = await llm(prompt, 80)
    return { text: r.text.replace(/^["']|["']$/g, '').slice(0, 200), source: r.source }
  })
}

function isPublicHttpUrl(u) {
  try {
    const x = new URL(u)
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return false
    const h = x.hostname
    return !(h === 'localhost' || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/.test(h) || h.endsWith('.local') || h.endsWith('.internal'))
  } catch { return false }
}

// Link summary: fetch the page text, ask Gemini for 3 points. Without a key: no summary (never fake).
async function summarizeLink(body) {
  const m = String(body).match(/https?:\/\/[^\s)>\]]+/i)
  if (!m) throw new Error('no link in message')
  if (!hasAI()) return { text: null, source: 'unavailable', url: m[0] }
  if (!isPublicHttpUrl(m[0])) throw new Error('link not allowed')
  // follow redirects by hand so every hop is checked against the public-URL rule
  let url = m[0], r
  for (let hop = 0; ; hop++) {
    if (!isPublicHttpUrl(url)) throw new Error('link not allowed')
    r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'GlanceBot/0.1' } })
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      if (hop >= 3) throw new Error('too many redirects')
      url = new URL(r.headers.get('location'), url).href
      continue
    }
    break
  }
  if (!r.ok) throw new Error('page returned ' + r.status)
  const html = (await r.text()).slice(0, 200000)
  const page = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 6000)
  if (page.length < 80) throw new Error('page has no readable text')
  const prompt = 'Summarize this web page in exactly 3 short numbered points (max 15 words each). Plain text.\n\n' + page
  return cached('s:' + prompt, async () => { const r = await llm(prompt, 500); return { text: r.text, source: r.source, url: m[0] } })
}

async function sttWhisper(wav) {
  let file = SAMPLE_WAV
  if (!file) {
    file = `/tmp/glance-stt-${Date.now()}.wav`
    await writeFile(file, wav)
  }
  try {
    const text = await new Promise((resolve, reject) => {
      execFile('python3', ['stt.py', file], { cwd: new URL('.', import.meta.url).pathname, timeout: 60000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error('whisper: ' + (stderr || err.message).slice(0, 200)))
        const t = stdout.trim()
        t ? resolve(t) : reject(new Error('whisper: empty transcript'))
      })
    })
    return text
  } finally {
    if (!SAMPLE_WAV) unlink(file).catch(() => {})
  }
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
  res.setHeader('access-control-allow-headers', 'content-type')
}

const server = http.createServer(async (req, res) => {
  cors(res)
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  try {
    if (req.url === '/api/queue' && req.method === 'GET') {
      const messages = BOT_TOKEN ? liveQueue.slice() : mockMessages
      return json(200, { messages, filtered: 3, mode: BOT_TOKEN ? 'telegram' : 'mock' })
    }
    if (req.url === '/api/digest' && req.method === 'GET') {
      if (!BOT_TOKEN) return json(200, { lines: mockDigest, mode: 'mock' })
      // live mode: digest of what actually arrived this session, grouped by chat
      const counts = new Map()
      for (const m of liveQueue) counts.set(m.chat, (counts.get(m.chat) || 0) + 1)
      const lines = [...counts.entries()].map(([chat, n]) => `${chat}: ${n} message${n === 1 ? '' : 's'} this session`)
      return json(200, { lines: lines.length ? lines : ['Nothing yet this session - send or forward a message to the bot.'], mode: 'telegram' })
    }
    if (req.url === '/api/reply' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req))
      if (BOT_TOKEN && byId.has(body.id)) await tg('sendMessage', { chat_id: byId.get(body.id), text: body.text })
      console.log(`reply ${body.id} (${String(body.text).length} chars)`)
      return json(200, { ok: true, delivered: !!(BOT_TOKEN && byId.has(body.id)) })
    }
    if (req.url === '/api/draft' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req))
      const m = liveQueue.find(x => x.id === body.id)
      const src = m || body
      if (!src.body) return json(400, { error: 'body required' })
      try { return json(200, await draftReply(src)) }
      catch (e) { console.error(e.message); return json(200, { text: TEMPLATE_DRAFT, source: 'template', error: 'ai failed' }) }
    }
    if (req.url === '/api/summary' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req))
      const m = liveQueue.find(x => x.id === body.id)
      try { return json(200, await summarizeLink((m || body).body || '')) }
      catch (e) { console.error(e.message); return json(200, { text: null, source: 'unavailable', error: e.message }) }
    }
    if (req.url === '/api/stt' && req.method === 'POST') {
      const wav = await readBody(req, true)
      if (GEMINI_API_KEY && wav.length > 100) return json(200, { text: await sttGemini(wav), stt: 'gemini' })
      if (WHISPER && (wav.length > 100 || SAMPLE_WAV)) return json(200, { text: await sttWhisper(wav), stt: SAMPLE_WAV ? 'whisper-sample' : 'whisper' })
      return json(200, { text: 'OK, I\'ll update you after lunch. (mock STT)', stt: 'mock' })
    }
    if (req.url === '/api/health') return json(200, { ok: true, telegram: !!BOT_TOKEN, gemini: !!GEMINI_API_KEY, nvidia: !!NVIDIA_API_KEY, cache: cache.size, whisper: WHISPER })
    json(404, { error: 'not found' })
  } catch (e) { console.error(e); json(500, { error: e.message }) }
})

function readBody(req, raw = false) {
  const max = raw ? 2 * 1024 * 1024 : 64 * 1024 // audio can be larger than JSON
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => { size += c.length; if (size > max) { reject(new Error('body too large')); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

server.listen(PORT, () => {
  console.log(`glance backend on :${PORT}  telegram=${!!BOT_TOKEN} gemini=${!!GEMINI_API_KEY}`)
  if (BOT_TOKEN) telegramLoop()
})
