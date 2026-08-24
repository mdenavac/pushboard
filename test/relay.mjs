/**
 * A minimal ntfy-compatible relay, for tests only.
 *
 * Two reasons this exists:
 *
 *  1. Hammering a free public service to test our own state machine is both
 *     rude and unreliable - it gets the runner's IP throttled, and then the
 *     tests fail for a reason that has nothing to do with the code.
 *  2. Failure injection. Chunk loss and 429 storms are exactly the paths that
 *     most need testing, and against the real relay they cannot be triggered
 *     on demand.
 *
 * Implements only what Pushboard uses: POST /<topic>, and a WebSocket at
 * /<topic>/ws that receives {"event":"message","message":...} frames.
 * No dependencies: the WebSocket handshake and framing are done by hand.
 */
import http from 'node:http';
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

/** Server -> client text frame. Unmasked, per RFC 6455. */
function encodeFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x81; // FIN + text
  return Buffer.concat([header, payload]);
}

/** Client -> server frames. We only care about close and ping. */
function readFrames(buf, onClose, onPing) {
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off], b1 = buf[off + 1];
    const opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f, p = off + 2;
    if (len === 126) { if (p + 2 > buf.length) break; len = buf.readUInt16BE(p); p += 2; }
    else if (len === 127) { if (p + 8 > buf.length) break; len = Number(buf.readBigUInt64BE(p)); p += 8; }
    if (masked) { if (p + 4 > buf.length) break; p += 4; }
    if (p + len > buf.length) break;
    if (opcode === 0x8) { onClose(); return buf.length; }
    if (opcode === 0x9) onPing();
    off = p + len;
  }
  return off;
}

export function startRelay() {
  /** topic -> Set<socket> */
  const subs = new Map();
  const state = {
    published: 0,
    rejected: 0,
    /** reject every request while true */
    blocked: false,
    /** reject the next N requests with 429, then behave */
    throttleFor: 0,
    /** reject with 42908 (daily quota) rather than 42901 (request rate) */
    quotaExhausted: false,
    /** drop the n-th delivery of a matching predicate before it reaches subscribers */
    dropNext: null,
    /** every published body, for assertions about what actually left the browser */
    log: [],
    /**
     * Preflights are counted separately because they are pure overhead: every
     * OPTIONS here is a request the real relay would charge us for, doubling
     * the cost of a publish. A test asserts this stays at zero.
     */
    preflights: 0,
    /** query strings we were called with, to prove cache=no really is sent */
    queries: []
  };

  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const topic = url.pathname.replace(/^\//, '').replace(/\/.*$/, '');
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS'
    };
    // Every request counts against the limiter, preflights included - which is
    // exactly why a preflighted publish costs twice as much as a plain one.
    const refuse = () => {
      if (state.blocked) return true;
      if (state.throttleFor > 0) { state.throttleFor--; state.rejected++; return true; }
      return false;
    };
    // The real relay routes /v1/health without a rate limiter, so it answers even
    // while everything else is being refused. Reproduce that: it is what lets a
    // paused client find out it is welcome again for free.
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      res.writeHead(state.blocked ? 503 : 200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ healthy: !state.blocked }));
      return;
    }
    if (req.method === 'OPTIONS') {
      state.preflights++;
      // The real relay fails its preflight when throttling, which surfaces in the
      // browser as a network error rather than a 429. Reproduce that faithfully.
      if (refuse()) { res.writeHead(429); res.end(); return; }
      res.writeHead(204, { ...cors, 'access-control-max-age': '600' }); res.end(); return;
    }
    if (req.method !== 'POST') { res.writeHead(405, cors); res.end(); return; }

    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (state.quotaExhausted) {
        state.rejected++;
        res.writeHead(429, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 42908, http: 429, error: 'limit reached: daily message quota reached' }));
        return;
      }
      if (refuse()) {
        res.writeHead(429, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 42901, http: 429, error: 'limit reached: too many requests' }));
        return;
      }
      if (body.length > 4096) {   // the real relay turns these into stored attachments
        state.rejected++;
        res.writeHead(400, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 40001, http: 400, error: 'message too large' }));
        return;
      }

      state.published++;
      state.log.push({ topic, body });
      state.queries.push(url.search);

      let deliver = true;
      if (typeof state.dropNext === 'function' && state.dropNext(body)) deliver = false;

      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: crypto.randomUUID(), time: Math.floor(Date.now() / 1000), event: 'message', topic }));

      if (!deliver) return;
      const frame = encodeFrame(JSON.stringify({
        id: crypto.randomUUID(), time: Math.floor(Date.now() / 1000),
        event: 'message', topic, message: body
      }));
      (subs.get(topic) || new Set()).forEach(sock => { try { sock.write(frame); } catch {} });
    });
  });

  srv.on('upgrade', (req, socket) => {
    const m = req.url.match(/^\/([^/]+)\/ws/);
    const key = req.headers['sec-websocket-key'];
    if (!m || !key) { socket.destroy(); return; }
    const topic = m[1];

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
    socket.setNoDelay(true);

    if (!subs.has(topic)) subs.set(topic, new Set());
    subs.get(topic).add(socket);
    socket.write(encodeFrame(JSON.stringify({ id: crypto.randomUUID(), event: 'open', topic })));

    let buf = Buffer.alloc(0);
    const close = () => { subs.get(topic)?.delete(socket); try { socket.destroy(); } catch {} };
    socket.on('data', d => {
      buf = Buffer.concat([buf, d]);
      const used = readFrames(buf, close, () => {});
      buf = buf.subarray(used);
    });
    socket.on('error', close);
    socket.on('close', () => subs.get(topic)?.delete(socket));
  });

  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        state,
        http: `http://127.0.0.1:${port}`,
        ws: `ws://127.0.0.1:${port}`,
        subscribers: t => (subs.get(t) || new Set()).size,
        close: () => new Promise(r => { subs.forEach(set => set.forEach(s => { try { s.destroy(); } catch {} })); srv.close(r); })
      });
    });
  });
}
