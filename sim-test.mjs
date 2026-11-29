// Drives the EvenHub simulator through its automation API; screenshots to shots/.
const BASE = 'http://127.0.0.1:9898'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const fs = await import('fs')
async function shot(name) {
  const r = await fetch(BASE + '/api/screenshot/glasses')
  fs.writeFileSync('shots/' + name + '.png', Buffer.from(await r.arrayBuffer()))
  console.log('shot', name)
}
async function input(action, wait = 1500) {
  await fetch(BASE + '/api/input', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) })
  await sleep(wait)
}
for (let i = 0; i < 20; i++) { try { await fetch(BASE + '/api/ping'); break } catch { await sleep(500) } }
await sleep(4000)
await shot('01-queue-m1')
await input('double_click', 14000); await shot('02-ai-draft-confirm')
await input('up', 1200)                      // cancel back to queue (swipe)
await input('click'); await input('click')   // skip to m3 (watchbot)
await shot('03-watchbot-card')
await input('up', 1500); await shot('04-watchbot-detail')
await input('click')                          // next (m4)
await input('click'); await input('click')    // m5, m6 link
await shot('05-link-card')
await input('up', 16000); await shot('06-link-summary')
await input('up', 800); await input('down', 2500); await shot('07-digest')
const c = JSON.parse(await (await fetch(BASE + '/api/console')).text())
console.log('console errors:', c.entries.filter(e => e.level === 'error').length)
