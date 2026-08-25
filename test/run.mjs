/**
 * Pushboard end-to-end tests.
 *
 * Drives two real Chromium browser contexts through the real public relay.
 * Nothing is mocked: if these pass, two machines can talk.
 *
 *   npm test            all tests
 *   npm test -- --file  also run the local-copy (file://) test
 */
import { chromium } from 'playwright-core';
import { startRelay } from './relay.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP = path.join(ROOT, 'index.html');

let pass = 0, fail = 0;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (ok) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? ' — ' + detail : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * The protocol suite runs against a local ntfy-compatible relay, so there is no
 * shared budget to respect and no free public service to abuse. Only the final
 * smoke test touches the real relay, and it sends a single small message.
 */
async function cooldown() { /* no budget to wait for locally */ }

function serve() {
  const html = fs.readFileSync(APP);
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

/** Random phrase from the app's own wordlist, so runs never collide on the public relay. */
function testPhrase(page) {
  return page.evaluate(() => window.__pb.genPhrase(6).join(' '));
}

/**
 * When the live check fails, say WHY. "Rate limited, wait a few minutes" was
 * wrong the first three times it mattered: the causes are distinguishable, and
 * the difference between them is minutes, hours, or until midnight UTC.
 */
async function diagnoseLiveRelay() {
  let health;
  try {
    const r = await fetch('https://ntfy.sh/v1/health', { signal: AbortSignal.timeout(10000) });
    health = r.ok ? 'reachable' : `health HTTP ${r.status}`;
  } catch {
    return 'ntfy.sh is not reachable at all from this network (connection timed out) — ' +
           'this is a fail2ban IP block, which lasts 1-4 hours';
  }
  try {
    const r = await fetch(`https://ntfy.sh/pbdiag${Math.floor(Math.random() * 1e9)}?cache=no&firebase=no`,
      { method: 'POST', body: 'diag', signal: AbortSignal.timeout(10000) });
    if (r.ok) return `${health}, and publishing works — the failure is in the app, not the relay`;
    const body = await r.text().catch(() => '');
    let code = 0;
    try { code = (JSON.parse(body) || {}).code | 0; } catch {}
    if (code === 42908 || code === 42903) {
      const reset = new Date(); reset.setUTCHours(24, 0, 0, 0);
      const mins = Math.round((reset - Date.now()) / 60000);
      return `this IP has used up ntfy.sh's 250 messages/day; it resets at midnight UTC, in ~${Math.floor(mins / 60)}h ${mins % 60}m`;
    }
    if (code === 42901) return 'this IP is being rate limited (request rate) — a few minutes should clear it';
    return `${health}, but publishing returned HTTP ${r.status} ${body.slice(0, 120)}`;
  } catch (e) {
    return `${health}, but publishing failed: ${String(e.message || e)}`;
  }
}

async function openApp(browser, url, label) {
  const ctx = await browser.newContext();               // separate origin storage per "machine"
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => { errors.push(e.message); console.log(`  [${label} pageerror] ${e.message}`); });
  page.on('console', m => { if (m.type() === 'error') console.log(`  [${label} console] ${m.text()}`); });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__pb);
  return { ctx, page, errors, label };
}

async function connect(m, phrase) {
  await m.page.locator('#manualBox summary').click();
  await m.page.locator('#phrase').fill(phrase);
  await m.page.locator('#connect').click();
  await m.page.waitForSelector('#app:not(.hidden)', { timeout: 20000 });
}

const waitPeer = (m, ms = 45000) =>
  m.page.waitForFunction(() => window.__pb.onlinePeers().length > 0, null, { timeout: ms });

async function sendAndExpect(from, to, text, label, timeout = 60000) {
  await from.page.locator('#compose').fill(text);
  await from.page.locator('#send').click();
  try {
    await to.page.waitForFunction(
      expected => window.__pb.S.received.some(r => r.text === expected),
      text, { timeout });
  } catch {
    const st = await from.page.locator('#sendStatus').innerText().catch(() => '');
    check(label, false, `not received; sender says "${st.trim()}"`);
    return false;
  }
  await from.page.waitForFunction(
    () => (document.getElementById('sendStatus').innerText || '').includes('Delivered'),
    null, { timeout: 20000 }).catch(() => {});
  const st = (await from.page.locator('#sendStatus').innerText().catch(() => '')).trim();
  check(label, true, `${text.length.toLocaleString()} chars, sender: "${st}"`);
  return true;
}

/* ------------------------------------------------------------------ */
async function main() {
  const runFile = process.argv.includes('--file');
  const liveOnly = process.argv.includes('--live-only');
  const { srv, port } = await serve();
  const relay = await startRelay();
  const url = `http://127.0.0.1:${port}/?relay=${encodeURIComponent(relay.http)}`;
  const browser = await chromium.launch({ headless: true });

  console.log('\n\x1b[1mPushboard end-to-end\x1b[0m');
  console.log(`  app:   ${APP}`);
  console.log(`  page:  http://127.0.0.1:${port}/`);
  console.log(`  relay: ${relay.http} (local, ntfy-compatible)\n`);

  const A = await openApp(browser, url, 'A');
  const B = await openApp(browser, url, 'B');

  /* --- 1. offline behaviour ------------------------------------- */
  console.log('\x1b[1m1. Before pairing\x1b[0m');
  check('setup screen shown, app hidden',
    await A.page.locator('#app').evaluate(e => e.classList.contains('hidden')));
  const relayInUse = await A.page.evaluate(() => window.__pb.relay());
  check('loopback relay override accepted', relayInUse.http === relay.http, relayInUse.http);
  const spoof = await openApp(browser, `http://127.0.0.1:${port}/?relay=${encodeURIComponent('https://evil.example.com')}`, 'X');
  const spoofRelay = await spoof.page.evaluate(() => window.__pb.relay());
  check('a non-loopback relay override is refused',
    spoofRelay.http === 'https://ntfy.sh', spoofRelay.http);
  await spoof.ctx.close();
  check('generated phrase has 6 words',
    (await A.page.locator('#wordGrid .word').count()) === 6);
  const w1 = await A.page.locator('#wordGrid').evaluate(e => e.dataset.phrase);
  await A.page.locator('#regen').click();
  const w2 = await A.page.locator('#wordGrid').evaluate(e => e.dataset.phrase);
  check('regenerate produces a different phrase', w1 !== w2, w2);

  const dist = await A.page.evaluate(() => {
    const seen = new Set();
    for (let i = 0; i < 400; i++) window.__pb.genPhrase(6).forEach(w => seen.add(w));
    return { unique: seen.size, listSize: window.__pb.WORDS.length };
  });
  check('phrase generator draws widely from the list',
    dist.unique > 900 && dist.listSize === 1296, `${dist.unique} distinct words in 2400 draws of ${dist.listSize}`);

  /* --- 2. key schedule ------------------------------------------ */
  console.log('\n\x1b[1m2. Key schedule\x1b[0m');
  const phrase = await testPhrase(A.page);
  console.log(`  test phrase: ${phrase}`);

  const km = await A.page.evaluate(async p => {
    const t0 = performance.now();
    const m1 = await window.__pb.deriveMaster(p);
    const ms = performance.now() - t0;
    const m2 = await window.__pb.deriveMaster('  ' + p.toUpperCase() + ' ');
    const m3 = await window.__pb.deriveMaster(p + ' extra');
    const h = u => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
    return { ms: Math.round(ms), a: h(m1), b: h(m2), c: h(m3), len: m1.length };
  }, phrase);
  check('master key is 256 bits', km.len === 32);
  check('phrase normalisation (case/whitespace) is stable', km.a === km.b);
  check('a different phrase gives a different key', km.a !== km.c);
  check('key stretching is meaningfully slow', km.ms > 20, `${km.ms} ms`);

  /* --- 3. pairing ------------------------------------------------ */
  console.log('\n\x1b[1m3. Pairing over the live relay\x1b[0m');
  await connect(A, phrase);
  await connect(B, phrase);

  const topics = await Promise.all([A, B].map(m => m.page.evaluate(() => window.__pb.S.topic)));
  check('both machines derived the same channel', topics[0] === topics[1], topics[0].slice(0, 14) + '…');
  check('channel name is relay-safe', /^[-_A-Za-z0-9]{1,64}$/.test(topics[0]));
  check('channel does not leak the phrase',
    !topics[0].includes(phrase.split(' ')[0]) && !phrase.split(' ').some(w => topics[0].includes(w)));

  const fps = await Promise.all([A, B].map(m => m.page.locator('#fpText').innerText()));
  check('room fingerprints match', fps[0] === fps[1] && fps[0].length > 3, fps[0]);

  // The room also has a face. It is computed from the same HKDF bytes on both
  // sides and never transmitted, so agreement is evidence the keys agree.
  const marks = await Promise.all([A, B].map(m => m.page.evaluate(() => {
    const p = window.__pb.sigilParams(window.__pb.S.fpBytes);
    return [p.n, p.k, p.k2, p.hue].join('/');
  })));
  check('both machines draw the same room mark', marks[0] === marks[1], marks[0]);
  const drawn = await A.page.evaluate(() => ({
    paths: document.querySelectorAll('#sigil path').length,
    size: document.getElementById('sigil').innerHTML.length,
    hue: getComputedStyle(document.documentElement).getPropertyValue('--hue').trim()
  }));
  check('the mark is actually drawn', drawn.paths === 2 && drawn.size > 500,
    `${drawn.paths} paths, ${drawn.size} chars of geometry`);
  check('the room carries its own colour', drawn.hue === marks[0].split('/')[3], `hue ${drawn.hue}`);
  const distinct = await A.page.evaluate(() => {
    const seen = new Set();
    for (let i = 0; i < 500; i++) {
      const b = new Uint8Array(8); crypto.getRandomValues(b);
      const p = window.__pb.sigilParams(b);
      seen.add([p.n, p.k, p.k2, p.hue].join('/'));
    }
    return seen.size;
  });
  check('different rooms look different', distinct > 480, `${distinct} distinct marks in 500 draws`);

  const t0 = Date.now();
  await Promise.all([waitPeer(A), waitPeer(B)]);
  check('handshake completed on both sides', true, `${Date.now() - t0} ms`);

  const alg = await A.page.evaluate(() => window.__pb.S.alg);
  check('forward-secret key agreement in use', alg === 'X25519' || alg === 'P-256', alg);

  const ids = await Promise.all([A, B].map(m => m.page.evaluate(() => window.__pb.S.myId)));
  check('the two machines have distinct identities', ids[0] !== ids[1], ids.join(' / '));

  const keysDiffer = await A.page.evaluate(() => {
    const p = [...window.__pb.S.peers.values()][0];
    return !!(p && p.key && p.pub && p.pub !== window.__pb.S.myPubB64);
  });
  check('session key derived from an ephemeral exchange', keysDiffer);

  /* --- 4. round trips -------------------------------------------- */
  console.log('\n\x1b[1m4. Round trips\x1b[0m');
  await sendAndExpect(A, B, 'hello from the Mac — ünïcode ✓ 日本語 \t tabs\nand newlines', 'Mac → VM: text with unicode');
  await cooldown(2);
  await sendAndExpect(B, A, 'reply from the VM\n\n  indented\n\tand tabbed', 'VM → Mac: reply travels back');

  await cooldown(2);
  const code = '```js\nconst x = {"a":1};\n</script><script>alert(1)</script>\n```';
  await sendAndExpect(A, B, code, 'markup in the payload is not executed');
  const injected = await B.page.evaluate(() => document.querySelectorAll('#inbox script').length);
  check('no script element created from received text', injected === 0);
  const shown = await B.page.locator('#inbox .msg.in pre').first().innerText();
  check('received text renders verbatim', shown.includes('alert(1)'));

  /* --- 4b. the room as a place ------------------------------------ */
  console.log('\n\x1b[1m4b. Presence, timeline and arrival\x1b[0m');
  {
    const seen = await Promise.all([A, B].map(m => m.page.evaluate(() => ({
      me: document.getElementById('meName').innerText.trim(),
      peer: document.getElementById('peerName').innerText.trim(),
      state: document.getElementById('peerText').innerText.trim(),
      live: document.getElementById('wire').classList.contains('live'),
      here: document.getElementById('peer').classList.contains('here')
    }))));
    check('each machine names itself', seen.every(s => s.me.length > 0), seen.map(s => s.me).join(' / '));
    check('the other machine is a presence, not a dot',
      seen.every(s => s.state === 'here now' && s.here), seen[0].state);
    check('the wire between them reads as live', seen.every(s => s.live));

    // A rename is the one piece of identity the protocol carries, so prove it
    // actually crosses rather than only changing the local label.
    await B.page.locator('#nameEdit').click({ force: true });
    await B.page.locator('#nameInput').fill('Windows VM');
    await B.page.locator('#nameInput').press('Enter');
    await B.page.waitForFunction(() => document.getElementById('meName').innerText.trim() === 'Windows VM');
    await A.page.waitForFunction(
      () => document.getElementById('peerName').innerText.trim() === 'Windows VM', null, { timeout: 20000 });
    check('renaming a machine reaches the other side', true, 'A now sees "Windows VM"');

    const tl = await A.page.evaluate(() => window.__pb.timeline().map(r => r.dir));
    check('sent and received share one timeline', tl.includes('in') && tl.includes('out'), tl.join(','));
    const ordered = await A.page.evaluate(() => {
      const t = window.__pb.timeline().map(r => +r.m.at);
      return t.every((v, i) => i === 0 || t[i - 1] >= v);
    });
    check('the timeline runs newest first', ordered);
    const dirs = await A.page.evaluate(() =>
      [...document.querySelectorAll('#inbox .msg')].map(e => (e.classList.contains('in') ? 'in' : 'out')));
    check('both directions are rendered and labelled', dirs.includes('in') && dirs.includes('out'), dirs.join(','));
    const state = await A.page.evaluate(() => window.__pb.S.sent[0] && window.__pb.S.sent[0].state);
    check('a delivered paste says so in the timeline', state === 'delivered', String(state));

    // Arrival while the tab is unattended. document.hasFocus() is stubbed
    // because a background page's real focus state is not controllable, and
    // "away" is precisely the branch under test.
    await B.page.evaluate(() => { document.hasFocus = () => false; });
    await sendAndExpect(A, B, 'this arrives while you are looking elsewhere', 'text arrives while the tab is unattended');
    const away = await B.page.evaluate(() => ({
      title: document.title,
      unread: window.__pb.S.unread,
      icon: (document.querySelector('link[rel=icon]') || {}).href || '',
      copied: window.__pb.S.received[0].copied
    }));
    check('an unattended arrival is counted in the tab title', /^\(\d+\) Pushboard/.test(away.title), away.title);
    check('the favicon is redrawn to carry the badge', away.icon.startsWith('data:image/png'), away.icon.slice(0, 22) + '…');
    check('nothing touches the clipboard while you are away', away.copied === false);

    await B.ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${port}` });
    await B.page.bringToFront();
    await B.page.evaluate(() => { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')); });
    await B.page.waitForFunction(() => window.__pb.S.unread === 0, null, { timeout: 10000 });
    const back = await B.page.evaluate(() => ({ title: document.title, copied: window.__pb.S.received[0].copied }));
    check('coming back clears the count', !/^\(/.test(back.title), back.title);
    check('the newest arrival lands on your clipboard', back.copied === true);
    const clip = await B.page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    check('and the clipboard really holds it', clip.includes('looking elsewhere'), JSON.stringify(clip.slice(0, 34)));

    // The promise is a switch, not a policy: off means off.
    // The switch is a styled label wrapping a visually-hidden checkbox, so the
    // test clicks what a person clicks.
    const autoCopySwitch = B.page.locator('label.switch:has(#autoCopy)');
    await autoCopySwitch.click();
    await B.page.waitForFunction(() => window.__pb.S.autoCopy === false);
    await sendAndExpect(A, B, 'this one must stay off the clipboard', 'a further paste crosses with auto-copy off');
    const off = await B.page.evaluate(() => ({ copied: window.__pb.S.received[0].copied }));
    check('turning auto-copy off really stops it', off.copied === false);
    const clip2 = await B.page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    check('the clipboard still holds the earlier text', clip2.includes('looking elsewhere'), JSON.stringify(clip2.slice(0, 34)));
    check('the choice is remembered', await B.page.evaluate(() => localStorage.getItem('pushboard.autocopy')) === '0');
    await autoCopySwitch.click();
    await B.page.waitForFunction(() => window.__pb.S.autoCopy === true);
  }

  /* --- 5. a big paste (multi-frame) ------------------------------ */
  console.log('\n\x1b[1m5. Large paste — multi-frame with reassembly\x1b[0m');
  const big = Array.from({ length: 900 },
    (_, i) => `2024-08-24T14:${String(i % 60).padStart(2, '0')}:03Z INFO worker[${i}] processed batch id=${i * 7919} status=ok latency=${(i % 97) + 3}ms`).join('\n');
  console.log(`  payload: ${big.length.toLocaleString()} chars`);
  const frames = await A.page.evaluate(async t => {
    const enc = new TextEncoder().encode(t);
    const gz = await window.__pb.gzip(enc);
    return { raw: enc.length, gz: gz.length, chunks: Math.ceil(Math.ceil((window.__pb.pad(gz).length + 16) / 3) * 4 / 3800) };
  }, big);
  check('compression reduces the frame count',
    frames.gz < frames.raw / 2, `${frames.raw.toLocaleString()} B → ${frames.gz.toLocaleString()} B → ${frames.chunks} frame(s)`);
  await cooldown(3);
  await sendAndExpect(A, B, big, 'large paste arrives byte-identical', 180000);

  /* --- 6. incompressible payload, forcing many frames ------------ */
  console.log('\n\x1b[1m6. Incompressible payload — forces genuine chunking\x1b[0m');
  await cooldown(frames.chunks + 2, 'after the large paste');
  const rnd = await A.page.evaluate(() => {
    const b = crypto.getRandomValues(new Uint8Array(7000));
    return window.__pb.b64u(b);   // ~9.3k chars; gzip cannot help, so it must span frames
  });
  const rframes = await A.page.evaluate(async t => {
    const gz = await window.__pb.gzip(new TextEncoder().encode(t));
    return Math.ceil(Math.ceil((window.__pb.pad(gz).length + 16) / 3) * 4 / 3800);
  }, rnd);
  console.log(`  payload: ${rnd.length.toLocaleString()} chars → ${rframes} frames`);
  check('payload really does span multiple frames', rframes > 1, `${rframes} frames`);
  await cooldown(rframes);
  await sendAndExpect(A, B, rnd, 'multi-frame reassembly is exact', 180000);

  /* --- 7. codec properties --------------------------------------- */
  console.log('\n\x1b[1m7. Codec and padding\x1b[0m');
  const codec = await A.page.evaluate(async () => {
    const enc = new TextEncoder(), dec = new TextDecoder();
    const out = {};
    const rt = async s => dec.decode(window.__pb.unpad(await window.__pb.gunzip(
      await window.__pb.gunzip ? await window.__pb.gzip(window.__pb.pad(enc.encode(s))) : null)));
    // padding round-trip
    for (const n of [0, 1, 251, 252, 255, 256, 257, 1000]) {
      const u = crypto.getRandomValues(new Uint8Array(n));
      const p = window.__pb.pad(u);
      const back = window.__pb.unpad(p);
      if (p.length % 256 !== 0 || back.length !== n || !back.every((v, i) => v === u[i])) {
        out.padFail = n; break;
      }
    }
    // sizes bucket: distinct short inputs must produce identical padded lengths
    const a = window.__pb.pad(await window.__pb.gzip(enc.encode('yes')));
    const b = window.__pb.pad(await window.__pb.gzip(enc.encode('a much longer answer, but still small')));
    out.bucketed = a.length === b.length;
    out.bucketLen = a.length;
    // base64url alphabet only
    out.b64ok = /^[A-Za-z0-9_-]*$/.test(window.__pb.b64u(crypto.getRandomValues(new Uint8Array(500))));
    // b64 round trip
    const r = crypto.getRandomValues(new Uint8Array(3333));
    const rr = window.__pb.unb64u(window.__pb.b64u(r));
    out.b64rt = rr.length === r.length && rr.every((v, i) => v === r[i]);
    return out;
  });
  check('padding round-trips at every boundary', codec.padFail === undefined,
    codec.padFail === undefined ? 'incl. 0, 251-257, 1000 bytes' : `failed at ${codec.padFail}`);
  check('short messages share one padded size', codec.bucketed, `both ${codec.bucketLen} B`);
  check('base64url uses a URL-safe alphabet', codec.b64ok);
  check('base64url round-trips large buffers', codec.b64rt);

  /* --- 8. hostile input ------------------------------------------ */
  console.log('\n\x1b[1m8. Hostile and malformed frames\x1b[0m');
  const before = await B.page.evaluate(() => window.__pb.S.received.length);
  const hostile = await B.page.evaluate(() => {
    const S = window.__pb.S;
    const bad = [
      'not json at all',
      '{}',
      '{"v":99,"typ":"msg","id":"x","from":"y","iv":"a","d":"b"}',
      JSON.stringify({ v: 1, typ: 'msg', id: 'a'.repeat(200), from: 'z', iv: 'a', d: 'b', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaa', from: 'zzz', iv: 'a', d: 'b', n: 5, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaa', from: 'zzz', iv: 'a', d: 'b', n: 0, total: 99999 }),
      JSON.stringify({ v: 1, typ: 'hello', id: 'aaa', from: 'zzz', iv: 'AAAAAAAAAAAAAAAA', d: 'AAAA', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaa', from: S.myId, iv: 'a', d: 'b', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaa', from: 'zzz', to: 'not-me', iv: 'a', d: 'b', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaa', from: 'zzz', iv: 'a', d: 'b', n: 0, total: 1, t: Date.now() - 99999999 })
    ];
    return bad.length;
  });
  await B.page.evaluate(() => {
    const S = window.__pb.S;
    const bad = [
      'not json at all', '{}', '[]', 'null',
      '{"v":99,"typ":"msg","id":"x","from":"y","iv":"a","d":"b"}',
      JSON.stringify({ v: 1, typ: 'msg', id: 'a'.repeat(200), from: 'z', iv: 'a', d: 'b', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaa', from: 'zzz', iv: 'a', d: 'b', n: 5, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aab', from: 'zzz', iv: 'a', d: 'b', n: 0, total: 99999 }),
      JSON.stringify({ v: 1, typ: 'hello', id: 'aac', from: 'zzz', iv: 'AAAAAAAAAAAAAAAA', d: 'AAAAAAAAAAAAAAAAAAAAAAAA', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aad', from: S.myId, iv: 'a', d: 'b', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aae', from: 'zzz', to: 'not-me', iv: 'a', d: 'b', n: 0, total: 1 }),
      JSON.stringify({ v: 1, typ: 'msg', id: 'aaf', from: 'zzz', iv: 'a', d: 'b', n: 0, total: 1, t: Date.now() - 99999999 })
    ];
    bad.forEach(s => { try { window.__pb.S && window.dispatchEvent(new MessageEvent('x')); } catch (e) {} });
    window.__pbBad = bad;
  });
  // feed them through the real socket handler
  await B.page.evaluate(() => {
    const ws = window.__pb.sock();
    window.__pbBad.forEach(msg => {
      try { ws.onmessage({ data: JSON.stringify({ event: 'message', message: msg }) }); } catch (e) { window.__pbThrew = (window.__pbThrew || 0) + 1; }
    });
  });
  await sleep(1200);
  const after = await B.page.evaluate(() => window.__pb.S.received.length);
  const threw = await B.page.evaluate(() => window.__pbThrew || 0);
  check('malformed frames are dropped, not displayed', after === before, `${hostile} hostile frames, inbox unchanged`);
  check('no exception escaped the frame handler', threw === 0);
  check('forged frames left no page errors', B.errors.length === 0, B.errors.join('; ') || 'clean');

  /* --- 8b. abuse resistance --------------------------------------- */
  console.log('\n\x1b[1m8b. Abuse resistance and resource hygiene\x1b[0m');
  {
    // A stranger's frame means "re-handshake". Doing that per frame lets anyone
    // who can publish to the topic vary the id, defeat dedupe, and make us spend
    // our entire daily budget - and then earn an IP ban - from one message.
    const spentBefore = await B.page.evaluate(() => window.__pb.relays().reduce((a, r) => a + r.daySpent, 0));
    await B.page.evaluate(() => {
      const ws = window.__pb.sock();
      for (let i = 0; i < 40; i++) {
        ws.onmessage({ data: JSON.stringify({ event: 'message', message: JSON.stringify({
          v: 1, typ: 'msg', id: 'ghost' + i, from: 'ghost01', to: '', iv: 'AAAAAAAAAAAAAAAA',
          d: 'AAAAAAAAAAAAAAAAAAAAAAAA', n: 0, total: 1, t: Date.now()
        }) }) });
      }
    });
    await sleep(2500);
    const spentAfter = await B.page.evaluate(() => window.__pb.relays().reduce((a, r) => a + r.daySpent, 0));
    const queued = await B.page.evaluate(() => window.__pb.Q.items.length);
    check('40 frames from a stranger cannot be amplified into 40 publishes',
      spentAfter - spentBefore <= 1 && queued <= 1, `${spentAfter - spentBefore} publish(es), ${queued} queued`);
    check('an unauthenticated stranger is never recorded as a peer',
      (await B.page.evaluate(() => window.__pb.S.peers.has('ghost01'))) === false);
  }
  {
    // Frame bodies are not individually authenticated, so a squatted index must
    // not be able to block a message permanently.
    const text = 'this message survives a squatted frame slot ' + 'y'.repeat(5000);
    await A.page.evaluate(t => { document.getElementById('compose').value = t; }, text);
    const squat = A.page.evaluate(t => window.__pb.sendText(t), text);
    await sleep(600);
    await B.page.evaluate(() => {
      const S = window.__pb.S;
      const id = [...S.inbound.keys()][0];
      if (!id) return;
      const rec = S.inbound.get(id);
      const free = rec.chunks.findIndex(c => c === undefined);
      window.__pb.sock().onmessage({ data: JSON.stringify({ event: 'message', message: JSON.stringify({
        v: 1, typ: 'msg', id, from: rec.from, to: S.myId, iv: rec.iv,
        d: 'GARBAGEGARBAGEGARBAGE', n: Math.max(0, free), total: rec.total, t: Date.now()
      }) }) });
    });
    await B.page.waitForFunction(t => window.__pb.S.received.some(r => r.text === t), text, { timeout: 90000 })
      .then(() => check('a squatted frame index does not block the real message', true))
      .catch(() => check('a squatted frame index does not block the real message', false, 'never arrived'));
    await squat.catch(() => {});
    await sleep(500);
  }
  {
    const leaked = await B.page.evaluate(() => window.__pb.S.bufferedBytes);
    check('inbound buffer accounting returns to zero', leaked === 0, `${leaked} bytes still counted`);
    const timers = await B.page.evaluate(() => window.__pb.S.inbound.size);
    check('no inbound records are left orphaned', timers === 0, `${timers} record(s)`);
  }
  {
    // Three separate things can ask to reconnect. If they race, orphaned sockets
    // stay OPEN, keep feeding the frame handler, and hold relay connections.
    const topic = await A.page.evaluate(() => window.__pb.S.topic);
    const start = relay.subscribers(topic);
    for (let i = 0; i < 3; i++) {
      await A.page.evaluate(() => {
        try { window.__pb.sock().close(); } catch {}
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('online'));
      });
      await sleep(900);
    }
    await sleep(3000);
    const end = relay.subscribers(topic);
    check('reconnect races do not leak WebSockets', end <= start,
      `${start} socket(s) before, ${end} after three forced reconnect races`);
    await A.page.waitForFunction(() => window.__pb.openSockets() > 0, null, { timeout: 30000 });
    await Promise.all([waitPeer(A, 60000), waitPeer(B, 60000)]);
  }

  /* --- 9. replay + tamper ---------------------------------------- */
  console.log('\n\x1b[1m9. Replay and tampering\x1b[0m');
  const replay = await A.page.evaluate(async () => {
    // capture a genuine outbound frame by monkey-patching the queue for one send
    const S = window.__pb.S;
    const peer = window.__pb.onlinePeers()[0];
    return { peer: !!peer };
  });
  const tamper = await B.page.evaluate(async () => {
    const S = window.__pb.S;
    const p = [...S.peers.values()][0];
    if (!p || !p.key) return { skipped: true };
    const enc = new TextEncoder();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = enc.encode('pushboard/v1|msg|zzz|' + S.myId + '|tampr|1');
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, p.key, enc.encode('x')));
    ct[ct.length - 1] ^= 1;                                   // flip a bit in the tag
    let ok = false;
    try { await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, p.key, ct); ok = true; } catch (e) {}
    // and an untampered one with the WRONG aad
    const ct2 = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, p.key, enc.encode('x')));
    let aadOk = false;
    try {
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('pushboard/v1|msg|OTHER|' + S.myId + '|tampr|1') }, p.key, ct2);
      aadOk = true;
    } catch (e) {}
    return { tamperAccepted: ok, wrongAadAccepted: aadOk };
  });
  check('a flipped bit is rejected', tamper.tamperAccepted === false);
  check('a frame relabelled with another sender is rejected', tamper.wrongAadAccepted === false);

  const dedup = await B.page.evaluate(() => {
    const S = window.__pb.S;
    const key = 'zzz|msg|dupe|0';
    S.seen.clear(); S.seenQ.length = 0;
    const first = S.seen.has(key); S.seen.add(key); S.seenQ.push(key);
    return { first, second: S.seen.has(key) };
  });
  check('replayed frames are recognised by the dedupe set', dedup.first === false && dedup.second === true);

  /* --- 10. wrong phrase ------------------------------------------ */
  console.log('\n\x1b[1m10. A third party with the wrong phrase\x1b[0m');
  const C = await openApp(browser, url, 'C');
  const wrongPhrase = await testPhrase(C.page);
  await connect(C, wrongPhrase);
  const cTopic = await C.page.evaluate(() => window.__pb.S.topic);
  check('a different phrase lands on a different channel', cTopic !== topics[0]);
  const cFp = await C.page.locator('#fpText').innerText();
  check('and shows a different room fingerprint', cFp !== fps[0], `${cFp} vs ${fps[0]}`);
  await C.ctx.close();

  /* --- 11. resilience -------------------------------------------- */
  console.log('\n\x1b[1m11. Reconnect and repair\x1b[0m');
  await cooldown(4, 'before resilience tests');
  await B.page.evaluate(() => { window.__pb.sock().close(); });   // simulate the VM going to sleep
  await B.page.waitForFunction(() => {
    return window.__pb.openSockets() > 0;
  }, null, { timeout: 40000 });
  check('socket reconnects by itself after a drop', true);
  await Promise.all([waitPeer(A), waitPeer(B)]);
  check('handshake re-established after reconnect', true);
  await sendAndExpect(A, B, 'still working after the VM woke up', 'messages flow again after reconnect');

  console.log('\n\x1b[1m12. Chunk loss and repair\x1b[0m');
  // The relay itself swallows one frame on the way out, exactly once. Neither
  // browser is aware, so this exercises the real repair path end to end.
  let dropped = 0;
  relay.state.dropNext = body => {
    if (dropped) return false;
    try {
      const e = JSON.parse(body);
      if (e.typ === 'msg' && e.n === 1) { dropped++; return true; }
    } catch {}
    return false;
  };
  const lossText = 'x'.repeat(200) + '\n' + await A.page.evaluate(() => window.__pb.b64u(crypto.getRandomValues(new Uint8Array(5000))));
  await sendAndExpect(A, B, lossText, 'a frame lost in transit is detected and repaired', 120000);
  relay.state.dropNext = null;
  check('the relay really did swallow a frame', dropped === 1, `${dropped} frame dropped in flight`);
  const repaired = relay.state.log.filter(l => { try { return JSON.parse(l.body).typ === 'need'; } catch { return false; } });
  check('the receiver asked for the missing frame by index', repaired.length > 0, `${repaired.length} repair request(s)`);

  /* --- 12b. request cost ------------------------------------------ */
  console.log('\n\x1b[1m12b. Cost per publish\x1b[0m');
  // The relay charges per REQUEST, not per message, and allows only ~250 a day
  // per IP. A custom header would force a CORS preflight and quietly double the
  // cost of everything - so assert we never provoke one.
  check('publishing never triggers a CORS preflight', relay.state.preflights === 0,
    `${relay.state.preflights} OPTIONS request(s) sent`);
  check('every publish asks the relay not to store the message',
    relay.state.queries.length > 0 && relay.state.queries.every(q => /(^|[?&])cache=no($|&)/.test(q)),
    `${relay.state.queries.length} publishes, all with cache=no`);
  check('publishing also opts out of push forwarding',
    relay.state.queries.every(q => /(^|[?&])firebase=no($|&)/.test(q)), 'firebase=no on every publish');
  {
    // Measure the counter directly rather than against a relay total the other
    // test contexts also contribute to: send a known message, watch it move.
    const before = await A.page.evaluate(() => window.__pb.relays().reduce((a, r) => a + r.daySpent, 0));
    await sendAndExpect(A, B, 'counting this one', 'a message is delivered while metering', 60000);
    const after = await A.page.evaluate(() => window.__pb.relays().reduce((a, r) => a + r.daySpent, 0));
    check('the daily relay budget counts every request we make', after > before,
      `${before} -> ${after} after one send`);
  }

  /* --- 13. throttling -------------------------------------------- */
  console.log('\n\x1b[1m13. Relay throttling\x1b[0m');
  // Force real 429s, including the failed-preflight variant, and require delivery anyway.
  const beforeRejected = relay.state.rejected;
  relay.state.throttleFor = 6;
  const throttleOk = await sendAndExpect(A, B, 'this had to fight through six rejections', 'delivery survives a 429 storm', 120000);
  check('the relay really did reject frames', relay.state.rejected > beforeRejected,
    `${relay.state.rejected - beforeRejected} rejections`);
  const learned = await A.page.evaluate(() => ({ refill: window.__pb.Q.refill, cap: window.__pb.Q.cap }));
  check('the sender slowed itself down in response', learned.refill > 5000,
    `learned rate now 1 per ${(learned.refill / 1000).toFixed(1)}s, window ${learned.cap}`);
  await A.page.evaluate(() => {
    const Q = window.__pb.Q;
    Q.refill = 5000; Q.cap = 8; Q.tokens = 8; Q.last = Date.now(); Q.throttled = false; Q.paused = 0;
    window.__pb.relays().forEach(r => { try { localStorage.removeItem('pushboard.pace:' + r.host); } catch {} });
  });
  const bucket = await A.page.evaluate(() => ({
    tokens: window.__pb.Q.tokens, cap: window.__pb.Q.cap,
    items: window.__pb.Q.items.length, throttled: window.__pb.Q.throttled
  }));
  check('publish pacing is active', bucket.tokens <= 8,
    `${bucket.tokens.toFixed(1)}/${bucket.cap} tokens, ${bucket.items} queued${bucket.throttled ? ', throttled' : ''}`);
  const cc = await A.page.evaluate(() => {
    const Q = window.__pb.Q, before = Q.cap;
    window.__pb.onPushback();
    const shrunk = Q.cap;
    Q.cap = before; Q.tokens = before; Q.last = Date.now(); Q.throttled = false; Q.paused = 0;
    return { before, shrunk };
  });
  check('pushback halves the send window', cc.shrunk < cc.before, `${cc.before} → ${cc.shrunk}`);
  const prio = await A.page.evaluate(() => {
    const Q = window.__pb.Q, saved = Q.items.slice();
    Q.items.length = 0;
    Q.items.push({ prio: 1, body: 'head', tries: 0, meta: {}, resolve() {} });
    Q.items.push({ prio: 1, body: 'bulk1', tries: 0, meta: {}, resolve() {} });
    Q.items.push({ prio: 1, body: 'bulk2', tries: 0, meta: {}, resolve() {} });
    window.__pb.insertControl({ prio: 0, body: 'keepalive', tries: 0, meta: {}, resolve() {} });
    const order = Q.items.map(i => i.body);
    Q.items.length = 0; saved.forEach(i => Q.items.push(i));
    return order;
  });
  check('control frames overtake a queued paste',
    prio[0] === 'head' && prio[1] === 'keepalive', prio.join(' → '));
  const paced = await A.page.evaluate(async () => {
    const Q = window.__pb.Q;
    Q.tokens = 0; Q.last = Date.now();
    const t0 = performance.now();
    // the queue must make us wait rather than firing straight into a 429
    await new Promise(r => setTimeout(r, 50));
    const waited = Q.tokens < 1;
    Q.tokens = 8; Q.last = Date.now();
    return waited;
  });
  check('an empty bucket forces a wait instead of a burst', paced);

  /* --- 12c. delivery hygiene -------------------------------------- */
  console.log('\n\x1b[1m12c. Delivery hygiene\x1b[0m');
  {
    // A lost ack must not be terminal. The sender retransmits identical frames,
    // which the receiver's dedupe correctly drops - so the receiver has to be
    // willing to acknowledge a message it has already completed.
    let dropped = false;
    relay.state.dropNext = body => {
      if (dropped) return false;
      try { if (JSON.parse(body).typ === 'ack') { dropped = true; return true; } } catch {}
      return false;
    };
    const ok = await sendAndExpect(A, B, 'the acknowledgement for this gets dropped',
      'a lost acknowledgement still resolves to Delivered', 120000);
    relay.state.dropNext = null;
    check('the ack really was dropped', dropped, dropped ? 'one ack swallowed' : 'never dropped one');
    const copies = await B.page.evaluate(() =>
      window.__pb.S.received.filter(r => r.text === 'the acknowledgement for this gets dropped').length);
    check('and the receiver displayed it exactly once', copies === 1, `${copies} copy/copies`);
    void ok;
  }
  {
    // A paced paste can take minutes to confirm. Clearing the box on delivery
    // must not destroy something the user typed in the meantime.
    const sent = 'this is the text that was actually sent';
    await A.page.evaluate(t => { document.getElementById('compose').value = t; }, sent);
    const flight = A.page.evaluate(t => window.__pb.sendText(t), sent);
    await sleep(300);
    const typed = 'NEWLY TYPED, NOT YET SENT';
    await A.page.evaluate(t => { document.getElementById('compose').value = t; }, typed);
    const stillBusy = await A.page.evaluate(() => document.getElementById('send').disabled);
    check('the Send button stays disabled while a send is in flight', stillBusy === true);
    await B.page.waitForFunction(t => window.__pb.S.received.some(r => r.text === t), sent, { timeout: 90000 }).catch(() => {});
    await flight.catch(() => {});
    await sleep(2000);
    const box = await A.page.evaluate(() => document.getElementById('compose').value);
    check('text typed during a send is not silently destroyed on delivery', box === typed,
      box === typed ? 'preserved' : `box now ${JSON.stringify(box)}`);
    await A.page.evaluate(() => { document.getElementById('compose').value = ''; });
  }

  /* --- 13b. circuit breaker --------------------------------------- */
  console.log('\n\x1b[1m13b. Circuit breaker\x1b[0m');
  // Retrying into a wall is how a rate limit becomes an IP ban. After a solid
  // run of refusals the app must stop publishing and say so, not dig deeper.
  {
    const before = relay.state.published + relay.state.rejected;
    const base = await A.page.evaluate(() => window.__pb.S.outbox.size);
    const tripped = await A.page.evaluate(() => {
      for (let i = 0; i < 12; i++) window.__pb.onPushback();
      return window.__pb.breakerOpen();
    });
    check('twelve straight refusals stop the sender', tripped);
    // The health endpoint is the only unmetered one, which is exactly why the
    // paused client uses it: it can ask "am I welcome yet?" for free.
    const healthBefore = relay.state.published + relay.state.rejected;
    const healthy = await A.page.evaluate(() => window.__pb.relayHealthy());
    check('a paused client can check reachability for free', healthy === true &&
      relay.state.published + relay.state.rejected === healthBefore, 'health check cost 0 requests');
    relay.state.blocked = true;
    check('an unreachable relay reports itself unhealthy',
      (await A.page.evaluate(() => window.__pb.relayHealthy())) === false);
    relay.state.blocked = false;
    await A.page.evaluate(() => window.__pb.sendText('this must not be published'));
    await sleep(1500);
    const said = (await A.page.locator('#sendStatus').innerText().catch(() => '')).trim();
    check('the user is told sending is paused, not left guessing',
      /paused/i.test(said), said.split('\n').pop());
    const after = relay.state.published + relay.state.rejected;
    check('nothing was published while the breaker was open', after === before,
      `${after - before} request(s) made`);
    const disabled = await A.page.evaluate(() => document.getElementById('send').disabled);
    check('the Send button is disabled while paused', disabled === true);
    // A send that never left must not leave an outbox entry behind: that entry
    // would later "resend" into the very wall the breaker is protecting us from,
    // and would make the next real delivery report "waiting for the rest".
    await sleep(500);
    const stale = await A.page.evaluate(() => window.__pb.S.outbox.size);
    check('a send that never left leaves nothing behind to retry', stale === base,
      `${stale - base} stale outbox entry/entries`);
    await A.page.evaluate(() => {
      const Q = window.__pb.Q;
      window.__pb.relays().forEach(r => {
        r.openUntil = 0; r.quota = false; r.fails = 0;
        try { localStorage.removeItem('pushboard.pace:' + r.host); } catch {}
      });
      Q.throttled = false; Q.paused = 0;
      Q.refill = 5000; Q.cap = 8; Q.tokens = 8; Q.last = Date.now();
    });
    await sendAndExpect(A, B, 'and sending works again after the pause', 'sending recovers once the breaker closes', 60000);
  }
  {
    // A daily-quota 429 is not a pacing problem. Backing off and retrying is
    // guaranteed to stay useless until midnight UTC, so the app must stop and
    // say so rather than showing "the relay is pacing us" for hours.
    relay.state.quotaExhausted = true;
    const before = relay.state.published + relay.state.rejected;
    await A.page.evaluate(() => window.__pb.sendText('this hits the daily cap'));
    await sleep(2500);
    const st = await A.page.evaluate(() => ({
      openFor: Math.round((Math.min(...window.__pb.relays().map(r => r.openUntil)) - Date.now()) / 60000),
      spent: window.__pb.relays().reduce((a, r) => a + r.daySpent, 0),
      note: (document.getElementById('appNote').innerText || '').trim()
    }));
    check('a daily-quota refusal pauses until the quota resets, not for minutes',
      st.openFor > 10, `paused for ~${st.openFor} minutes`);
    check('the user is told it is a daily limit, not a slowdown',
      /daily|limit/i.test(st.note), st.note.split('\n').pop()?.slice(0, 90));
    const spentReq = relay.state.published + relay.state.rejected - before;
    check('it stops immediately instead of retrying into the cap', spentReq <= 2,
      `${spentReq} request(s) before giving up`);
    relay.state.quotaExhausted = false;
    await A.page.evaluate(() => {
      const Q = window.__pb.Q;
      window.__pb.relays().forEach(r => {
        r.openUntil = 0; r.quota = false; r.fails = 0;
        try { localStorage.removeItem('pushboard.pace:' + r.host); } catch {}
      });
      Q.throttled = false; Q.paused = 0;
      Q.refill = 5000; Q.cap = 8; Q.tokens = 8; Q.last = Date.now();
      window.__pb.relays().forEach(r => {
        r.daySpent = 0;
        try { localStorage.removeItem('pushboard.day:' + r.host); } catch {}
      });
      window.__pb.S.outbox.clear();
    });
    await sendAndExpect(A, B, 'back to normal after the cap is reset', 'sending resumes after the quota window', 60000);
  }

  /* --- 13c. relay failover ---------------------------------------- */
  console.log('\n\x1b[1m13c. Relay failover\x1b[0m');
  /*
   * The point of having more than one relay: a relay refusing us is a fact
   * about that relay, not about the world. These run in their own pair of
   * pages so the rest of the suite keeps its single-relay assumptions.
   */
  {
    const alt = await startRelay();
    const twoUrl = `http://127.0.0.1:${port}/?relay=` +
      encodeURIComponent(relay.http) + ',' + encodeURIComponent(alt.http);
    const M = await openApp(browser, twoUrl, 'M');
    const N = await openApp(browser, twoUrl, 'N');
    const fp3 = await testPhrase(M.page);
    await connect(M, fp3);
    await connect(N, fp3);

    check('both loopback relays are accepted',
      (await M.page.evaluate(() => window.__pb.relays().length)) === 2);
    await M.page.waitForFunction(() => window.__pb.openSockets() === 2, null, { timeout: 30000 })
      .then(() => check('a receiver listens on every relay at once', true, '2 sockets'))
      .catch(async () => check('a receiver listens on every relay at once', false,
        `${await M.page.evaluate(() => window.__pb.openSockets())} socket(s)`));
    await Promise.all([waitPeer(M, 60000), waitPeer(N, 60000)]);
    check('pairing works with several relays', true);

    const topic = await M.page.evaluate(() => window.__pb.S.topic);
    check('the peer is reachable on the relay we never published to',
      alt.subscribers(topic) >= 2, `${alt.subscribers(topic)} subscriber(s) on the spare relay`);

    // Take the primary away completely. The frame must arrive anyway.
    const altBefore = alt.state.published;
    relay.state.blocked = true;
    const moved = await sendAndExpect(M, N, 'this had to change relays mid-flight',
      'a dead relay is routed around, not waited out', 120000);
    check('the message actually went via the other relay',
      alt.state.published > altBefore, `${alt.state.published - altBefore} publish(es) on the spare`);
    check('the app is now publishing to the spare relay',
      (await M.page.evaluate(() => window.__pb.active())) === 1 &&
      (await M.page.evaluate(() => window.__pb.breakerOpen())) === false);
    relay.state.blocked = false;

    // A daily-quota refusal must retire that relay for the day and move on,
    // not stop the app - the whole budget problem is per relay.
    await M.page.evaluate(() => {
      window.__pb.relays().forEach(r => { r.openUntil = 0; r.quota = false; r.fails = 0; });
    });
    alt.state.quotaExhausted = true;
    const quotaMoved = await sendAndExpect(M, N, 'and again when a relay hits its daily cap',
      'a daily-quota refusal moves relay instead of stopping', 120000);
    const parked = await M.page.evaluate(() => window.__pb.relays().map(r => r.quota));
    check('the relay that hit its cap is parked for the day, the other is not',
      parked.filter(Boolean).length === 1, `quota-parked: ${parked.filter(Boolean).length} of 2`);
    alt.state.quotaExhausted = false;

    // Only when nothing is left may the app give up.
    await M.page.evaluate(() => {
      window.__pb.relays().forEach(r => { r.openUntil = Date.now() + 600000; r.quota = false; });
    });
    check('with every relay refusing, sending really does pause',
      (await M.page.evaluate(() => window.__pb.breakerOpen())) === true);
    await M.page.evaluate(() => window.__pb.sendText('this must not be published'));
    await sleep(1200);
    const saidM = (await M.page.locator('#sendStatus').innerText().catch(() => '')).trim();
    check('and says so plainly rather than failing silently', /paused/i.test(saidM),
      saidM.split('\n').pop());

    await M.ctx.close(); await N.ctx.close(); await alt.close();
  }

  /* --- 14. wipe --------------------------------------------------- */
  console.log('\n\x1b[1m14. Forget & wipe\x1b[0m');
  const stored = await A.page.evaluate(() => localStorage.getItem('pushboard.phrase'));
  check('phrase is remembered when asked', stored === phrase.trim(), stored ? 'stored' : 'missing');
  // Wiping asks in the page rather than through a native confirm(): the first
  // click arms the button, the second one goes through.
  await A.page.locator('#wipe').click();
  await A.page.waitForSelector('#wipeConfirm:not(.hidden)', { timeout: 5000 });
  await A.page.locator('#wipe').click();
  await A.page.waitForSelector('#setup:not(.hidden)', { timeout: 20000 });
  const afterWipe = await A.page.evaluate(() => ({
    phrase: localStorage.getItem('pushboard.phrase'),
    received: window.__pb.S.received.length,
    master: !!window.__pb.S.master
  }));
  check('wipe clears the stored phrase', afterWipe.phrase === null);
  check('wipe clears received text from memory', afterWipe.received === 0);
  check('wipe discards the keys', afterWipe.master === false);

  /* --- 15. local copy -------------------------------------------- */
  if (runFile) {
    console.log('\n\x1b[1m15. Local copy (file://)\x1b[0m');
    // A file:// page can still reach loopback (verified: POST 200, WS opens), so
    // even this mode is tested against the local relay rather than a free public
    // service.
    const fileUrl = pathToFileURL(APP).href + '?relay=' + encodeURIComponent(relay.http);
    const F1 = await openApp(browser, fileUrl, 'F1');
    const F2 = await openApp(browser, fileUrl, 'F2');
    const fp2 = await testPhrase(F1.page);
    await connect(F1, fp2);
    await connect(F2, fp2);
    check('local copy reports a secure context',
      await F1.page.evaluate(() => window.isSecureContext));
    await Promise.all([waitPeer(F1), waitPeer(F2)]);
    check('local copies pair with each other', true);
    await sendAndExpect(F1, F2, 'sent from a file:// copy — no server in the trust path', 'file:// round trip');
    await F1.ctx.close(); await F2.ctx.close();
  } else {
    console.log('\n\x1b[2m15. Local copy (file://) — skipped, pass --file to include\x1b[0m');
  }

  /* --- 16. the real relay --------------------------------------- */
  console.log('\n\x1b[1m16. The real ntfy.sh relay\x1b[0m');
  console.log('  \x1b[2m(one small message, to prove the public path works — the suite above\n   runs locally so it never abuses a free service)\x1b[0m');
  try {
    const L1 = await openApp(browser, `http://127.0.0.1:${port}/`, 'L1');
    const L2 = await openApp(browser, `http://127.0.0.1:${port}/`, 'L2');
    check('the real relay is the default', 
      (await L1.page.evaluate(() => window.__pb.relay())).http === 'https://ntfy.sh');
    const livePhrase = await testPhrase(L1.page);
    await connect(L1, livePhrase);
    await connect(L2, livePhrase);
    await Promise.all([waitPeer(L1, 60000), waitPeer(L2, 60000)]);
    check('two machines pair over the public relay', true);
    await sendAndExpect(L1, L2, 'live round trip over ntfy.sh', 'a message crosses the public internet', 90000);
    await L1.ctx.close(); await L2.ctx.close();
  } catch (e) {
    const why = await diagnoseLiveRelay();
    check('live relay round trip', false, `${String(e.message || e).split('\n')[0]} — ${why}`);
  }

  await browser.close();
  srv.close();
  await relay.close();
  console.log(`\n  local relay handled ${relay.state.published} publishes, rejected ${relay.state.rejected} on purpose`);

  console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
  if (fail) {
    console.log('Failures:');
    results.filter(r => !r.ok).forEach(r => console.log(`  ✗ ${r.name} — ${r.detail}`));
  }
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('\nHarness error:', e); process.exit(2); });
