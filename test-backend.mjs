// Backend endpoint tests for server.mjs (mock mode, no keys needed).
// Usage: node test-backend.mjs   (starts its own server on a random port, exits nonzero on failure)
import { spawn } from 'node:child_process'

const PORT = 8800 + Math.floor(Math.random() * 500)
const BASE = `http://127.0.0.1:${PORT}`
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

let passed = 0, failed = 0
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`ok   ${name}`) }
  else { failed++; console.log(`FAIL ${name} ${extra}`) }
}

const srv = spawn('node', ['server.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' })
process.on('exit', () => srv.kill())

for (let i = 0; i < 30; i++) { try { await fetch(BASE + '/api/health'); break } catch { await sleep(300) } }

const j = (r) => r.json()

// health
{
  const r = await fetch(BASE + '/api/health').then(j)
  check('health: ok flag', r.ok === true)
  check('health: mock mode (no telegram)', r.telegram === false)
}

// queue: mock messages, required fields, mode flag
{
  const r = await fetch(BASE + '/api/queue').then(j)
  check('queue: mock mode', r.mode === 'mock')
  check('queue: 6 mock messages', r.messages.length === 6, `got ${r.messages.length}`)
  const m = r.messages[0]
  check('queue: message shape', ['id', 'sender', 'chat', 'time', 'vip', 'kind', 'body'].every(k => k in m))
  check('queue: vip filter flags present', r.messages.some(x => x.vip === true) && r.messages.some(x => x.vip === false))
  check('queue: bodies capped at 300 chars', r.messages.every(x => x.body.length <= 300))
  check('queue: filtered counter present', typeof r.filtered === 'number')
}

// digest
{
  const r = await fetch(BASE + '/api/digest').then(j)
  check('digest: 3 lines', Array.isArray(r.lines) && r.lines.length === 3)
  check('digest: mock mode flagged honestly', r.mode === 'mock')
}

// reply: accepted, not delivered in mock mode (no token), never throws
{
  const r = await fetch(BASE + '/api/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'm1', text: 'thanks!' }) }).then(j)
  check('reply: ok in mock mode', r.ok === true)
  check('reply: not marked delivered without bot token', r.delivered === false)
}

// stt: mock transcript without keys
{
  const r = await fetch(BASE + '/api/stt', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(2048, 1) }).then(j)
  check('stt: returns text', typeof r.text === 'string' && r.text.length > 0)
  check('stt: mock backend flagged honestly', r.stt === 'mock')
}

// draft: without a key it is a template and says so (never claims AI)
{
  const r = await fetch(BASE + '/api/draft', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sender: 'Dina', chat: 'Family', body: 'Lunch tomorrow at 12?' }) }).then(j)
  check('draft: returns text', typeof r.text === 'string' && r.text.length > 0)
  check('draft: flagged template without key', r.source === 'template')
  const r2 = await fetch(BASE + '/api/draft', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  check('draft: 400 without body', r2.status === 400)
}

// summary: no key -> unavailable, never a fake summary
{
  const r = await fetch(BASE + '/api/summary', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: 'read https://example.com/a' }) }).then(j)
  check('summary: unavailable without key', r.source === 'unavailable' && r.text === null)
}


// cache + provider fallback labels (no keys: honest template/unavailable, never cached, never fake AI)
{
  const post = (p, b) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(j)
  const a = await post('/api/draft', { body: 'Can you review the PR today?', sender: 'x', chat: 'y' })
  const b = await post('/api/draft', { body: 'Can you review the PR today?', sender: 'x', chat: 'y' })
  check('draft without any AI key is labeled template', a.source === 'template' && b.source === 'template')
  const s = await post('/api/summary', { body: 'read https://example.com/a' })
  check('summary without any AI key is unavailable, no text', s.source === 'unavailable' && s.text === null)
  const h = await fetch(BASE + '/api/health').then(j)
  check('health reports nvidia flag and cache size', h.nvidia === false && h.cache === 0)
}


// fallback provider + cache, against a local mock of the NVIDIA endpoint (Gemini key deliberately invalid)
{
  const { createServer } = await import('node:http')
  let hits = 0
  const mock = createServer((req, res) => { hits++; req.resume(); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'Sure, sending it now.' } }] })) })
  await new Promise(r => mock.listen(0, '127.0.0.1', r))
  const P2 = 8300 + Math.floor(Math.random() * 400), B2 = `http://127.0.0.1:${P2}`
  const s2 = spawn('node', ['server.mjs'], { env: { ...process.env, PORT: String(P2), GEMINI_API_KEY: 'invalid', NVIDIA_API_KEY: 'test', NVIDIA_URL: `http://127.0.0.1:${mock.address().port}/v1/chat/completions` }, stdio: 'ignore' })
  for (let i = 0; i < 30; i++) { try { await fetch(B2 + '/api/health'); break } catch { await sleep(300) } }
  const post = (b) => fetch(B2 + '/api/draft', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(j)
  const a = await post({ body: 'Send me the file?', sender: 'x', chat: 'y' })
  check('fallback: NVIDIA answers when Gemini fails, labeled nvidia', a.source === 'nvidia' && a.text === 'Sure, sending it now.', JSON.stringify(a))
  const before = hits
  const b = await post({ body: 'Send me the file?', sender: 'x', chat: 'y' })
  check('cache: repeat draft served from cache, no new provider call', b.cached === true && hits === before)
  s2.kill(); mock.close()
}


// limiter (Gemini capped at 2/min against a local mock), SSRF guard, body cap
{
  const { createServer } = await import('node:http')
  let gHits = 0
  const mk = (fn) => new Promise(r => { const sv = createServer((req, res) => { req.resume(); res.setHeader('content-type', 'application/json'); fn(res) }); sv.listen(0, '127.0.0.1', () => r(sv)) })
  const gem = await mk(res => { gHits++; res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini says ok.' }] } }] })) })
  const nv = await mk(res => res.end(JSON.stringify({ choices: [{ message: { content: 'NVIDIA says ok.' } }] })))
  const P3 = 8700 + Math.floor(Math.random() * 300), B3 = `http://127.0.0.1:${P3}`
  const s3 = spawn('node', ['server.mjs'], { env: { ...process.env, PORT: String(P3), GEMINI_API_KEY: 'k', GEMINI_PER_MIN: '2', GEMINI_BASE: `http://127.0.0.1:${gem.address().port}/v1beta`, NVIDIA_API_KEY: 'k', NVIDIA_URL: `http://127.0.0.1:${nv.address().port}/v1/chat/completions` }, stdio: 'ignore' })
  for (let i = 0; i < 30; i++) { try { await fetch(B3 + '/api/health'); break } catch { await sleep(300) } }
  const post = (p, b) => fetch(B3 + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(j)
  const rs = []
  for (let i = 0; i < 4; i++) rs.push(await post('/api/draft', { body: 'message number ' + i, sender: 'x', chat: 'y' }))
  check('limiter: only 2 Gemini calls per minute reach the provider', gHits === 2, `hits ${gHits}`)
  check('limiter: calls over the cap fall back to NVIDIA, labeled', rs.filter(x => x.source === 'gemini').length === 2 && rs.filter(x => x.source === 'nvidia').length === 2, JSON.stringify(rs.map(x => x.source)))
  for (const u of ['http://127.0.0.1:1/x', 'http://localhost/x', 'http://169.254.169.254/latest', 'http://10.0.0.5/x', 'http://192.168.1.1/x', 'file:///etc/passwd']) {
    const r = await post('/api/summary', { body: 'see ' + u })
    check('ssrf guard blocks ' + u, r.source === 'unavailable' && r.text === null)
  }
  const big = await fetch(B3 + '/api/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'x', text: 'a'.repeat(200000) }) }).catch(() => ({ status: 0 }))
  check('oversized JSON body is rejected', big.status !== 200)
  check('server alive after oversized body', (await fetch(B3 + '/api/health').then(j)).ok === true)
  s3.kill(); gem.close(); nv.close()
}

// error paths
{
  const r = await fetch(BASE + '/api/nope')
  check('unknown route: 404', r.status === 404)
  const r2 = await fetch(BASE + '/api/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' })
  check('bad JSON body: 500 with error, no crash', r2.status === 500)
  const r3 = await fetch(BASE + '/api/health').then(j)
  check('server still alive after bad request', r3.ok === true)
}

srv.kill()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
