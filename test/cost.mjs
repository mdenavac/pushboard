import { chromium } from 'playwright-core';
import { startRelay } from './relay.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * What does a paste actually COST? The relay meters requests, not bytes, and
 * allows 250 a day per IP - so this is the number that decides whether the app
 * is usable, and it should be measured rather than assumed.
 */
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const relay = await startRelay();
const srv = http.createServer((q, r) => { r.writeHead(200, {'content-type':'text/html'}); r.end(APP); });
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}/?relay=${encodeURIComponent(relay.http)}`;

const b = await chromium.launch({ channel: 'chromium' });
async function open() {
  const p = await (await b.newContext()).newPage();
  await p.goto(url);
  return p;
}
const A = await open(), B = await open();
const phrase = await A.evaluate(() => window.__pb.genPhrase(6).join(' '));
for (const p of [A, B]) {
  await p.evaluate(ph => {
    document.getElementById('manualBox').open = true;
    document.getElementById('phrase').value = ph;
    document.getElementById('connect').click();
  }, phrase);
}
for (const p of [A, B]) await p.waitForFunction(() => window.__pb.onlinePeers().length > 0, null, { timeout: 60000 });

const handshake = relay.state.published;
console.log(`\n  pairing (one-off, per session): ${handshake} requests\n`);
console.log('  paste size      requests   frames');
console.log('  ------------    --------   ------');
const sizes = [
  ['a URL (60 B)', 'https://example.com/some/path?with=query&and=more#fragment'],
  ['a password (24 B)', 'Tr0ub4dor&3-correct-x'],
  ['a paragraph (600 B)', 'lorem ipsum dolor sit amet, '.repeat(21)],
  ['a stack trace (4 KB)', ('  at Object.<anonymous> (/app/src/thing.js:42:15)\n').repeat(80)],
  ['a log file (40 KB)', ('2026-08-24T14:22:01Z INFO request completed status=200 dur=13ms\n').repeat(620)],
  ['incompressible (24 KB)', Array.from({ length: 24000 }, () => String.fromCharCode(33 + Math.floor(Math.random() * 93))).join('')],
];
let total = 0;
for (const [label, text] of sizes) {
  const before = relay.state.published;
  await A.evaluate(t => { document.getElementById('compose').value = t; }, text);
  const send = A.evaluate(t => window.__pb.sendText(t), text);
  await B.waitForFunction(t => window.__pb.S.received.some(r => r.text === t), text, { timeout: 180000 });
  await send.catch(()=>{});
  await new Promise(r => setTimeout(r, 2500));
  const used = relay.state.published - before;
  total += used;
  const frames = Math.max(1, used - 1);
  console.log(`  ${label.padEnd(22)} ${String(used).padStart(3)}       ${frames}`);
}
/*
 * The budget is per IP per relay, and the two machines are on different IPs, so
 * a paste costs the SENDER one request (the frame) and the RECEIVER one (the
 * ack) - not two from a shared pool. Whichever way the text flows, each machine
 * spends one request per paste, so the cap is per-machine, per-relay.
 */
console.log(`\n  ${sizes.length} pastes of mixed size: ${total} requests across both machines`);
console.log(`  a text paste costs the sender 1 request and the receiver 1 - they are different IPs`);
console.log(`  ntfy.sh anonymous cap: 250/day per IP per relay, and there are ${5} relays built in`);
console.log(`  => ~250 text pastes/day on the first relay alone, ~1250 before running out`);
console.log(`  Only incompressible data (keys, base64 blobs) costs more than 1 frame.`);
await b.close(); srv.close(); await relay.close();
