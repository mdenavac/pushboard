# Pushboard

A one-user, transient, two-way shared clipboard. Paste text into Chrome on one machine, it
appears in Chrome on the other. Encrypted end to end, stored nowhere, and contained in a
single HTML file with no dependencies and no build step.

Built for a specific problem: a Mac and a remote corporate Windows VDI where clipboard
redirection simply is not wired up.

**Live: https://mdenavac.github.io/pushboard/**

---

## How to use it

1. Open Pushboard on both machines.
2. On the first, copy the six-word phrase it generates.
3. On the second, open **“I already have a phrase”**, type the same words, press
   **Open the room**.
4. Both machines should now show **the same mark and the same three words**. That mark is
   drawn from your key, not sent over the wire, so two matching marks mean two matching
   keys. The other machine appears beside yours, by name, with a live wire between them.
5. Type or paste, press **Send across** (or `⌘/Ctrl + Enter`). It crosses in about a second
   and lands in **What has crossed** — one timeline holding both directions, so you can see
   what you sent as well as what arrived.

Each machine names itself from its platform (*Mac*, *Windows*), and you can rename yours by
clicking the pencil beside it — the new name reaches the other side straight away.

The version is shown next to the title, in the footer and in the browser tab, so when the two
machines are running different copies — one saved locally, one just reloaded from the web —
you can tell at a glance which build you are actually testing.

### Arrivals, and your clipboard

Two switches sit under the room, and both are remembered on the device:

| Switch | Default | What it does |
| --- | --- | --- |
| **Auto-copy** | on | The moment you come back to the Pushboard tab, the newest arrival is placed on your clipboard, ready to paste. Nothing is copied while you are away — Chrome only permits a clipboard write while the tab is focused, and it is the wrong moment anyway. |
| **Sound** | on | A short chime when text arrives while you are looking at something else. Silent when you are already watching. |

While the tab is in the background, an arrival also puts a count in the tab title and a dot
on the favicon — on a VDI this tab sits behind everything all day, so the tab strip is the
only surface the app can honestly claim.

If you turn auto-copy off, Pushboard never touches your clipboard on its own and every copy
is your explicit click on the **Copy** button, which is always there either way.

---

## How the data actually transits

Nothing is peer-to-peer, and GitHub is never in the data path. Both machines make *outbound*
HTTPS connections to public [ntfy](https://ntfy.sh) relays on port 443 — which is exactly
why this works through corporate NAT, firewalls and VDI: neither side ever has to accept an
inbound connection.

```
   MACHINE A                       RELAYS                       MACHINE B
       │                    ntfy.sh ─┬─ envs.net ─┬─ …               │
       │  1. HTTPS POST /<topic>     │            │                  │
       │     to ONE relay            │            │                  │
       ├────────────────────────────>│            │                  │
       │                             │ 2. in-memory fan-out          │
       │                             │    (nothing persisted)        │
       │                             ├──────────────────────────────>│
       │                             │  B is subscribed to ALL of    │
       │                             │  them, so it does not matter  │
       │<────────────────────────────┼──────────────────────────────┤│
       │  3. ack — same way back, possibly via a different relay      │
```

**Outbound is an HTTP POST, inbound is a WebSocket.** Each machine holds one long-lived
socket **per relay** for receiving, and fires short POSTs at **one** relay to send. Both sit
on the same topic; a random per-tab device id sorts out direction and suppresses your own
echo.

### Why several relays

A relay is the only thing here that can refuse you, and the refusals are per relay and per
IP address: a daily quota, a rate limit, a corporate proxy that blocks one host, an operator
having a bad day. So Pushboard publishes to one relay but **subscribes to all of them**.

That single asymmetry is what makes failover need no coordination. Each machine can move to
a different relay for its own reasons, at its own moment, and the two still meet — because
the other side is already listening everywhere. There is no agreement to reach, no setting
to keep in sync, and no way to end up on separate islands. After three refusals in a row
Pushboard parks that relay and continues on the next one, and tells you it did.

The relays are untrusted by design, so this costs nothing in security: every one of them
sees the same ciphertext, and a relay you have never published to learns only that some IP
subscribed to a random-looking string.

The relay is a dead drop. The `Cache: no` header means it fans each message out in memory to
whoever is subscribed *right now* and writes nothing to disk. Verified: re-reading the topic
with `since=all` afterwards returns nothing.

One paste, end to end:

| Step | Result |
| --- | --- |
| You press Send | e.g. 30 KB of log text |
| gzip | shrinks roughly 10× |
| pad to a 256-byte boundary | blurs the true length |
| AES-256-GCM, random 96-bit IV, authenticated headers | ciphertext |
| base64url, sliced into ≤3800-char frames | 1 frame |
| POST per frame → relay → peer's WebSocket | ~80–200 ms first hop |
| reassemble, decrypt, gunzip, display | byte-identical |
| authenticated `ack` returns | sender shows **Delivered** |

---

## Security

**Trust base: Chrome + this one HTML file + your phrase.** Everything else is assumed
hostile, including the relay and the network.

### Key schedule

```
phrase ──PBKDF2-SHA256, 600 000 rounds──> master key (256-bit)
master ──HKDF──> relay topic          (one-way; the relay cannot work back to your phrase)
master ──HKDF──> handshake key
master ──HKDF──> room fingerprint     (the three words *and* the mark shown on both screens)

per tab: an ephemeral X25519 key pair, held in RAM and never written down
  session key = HKDF( ECDH(mine, theirs) ‖ master , salt = the two public keys, sorted )
```

Mixing the master key into the session key means someone who tampers with the handshake
still cannot read anything — they would need the phrase as well. Sorting the public keys
makes both sides derive the same key regardless of who spoke first.

Every frame is AES-256-GCM with the protocol version, frame type, sender, recipient, message
id and frame count bound in as authenticated data. A frame that fails authentication is
dropped silently.

### What each party can see

| Position | What they get |
| --- | --- |
| Your ISP, or anyone on the wire | A TLS connection to a relay. Nothing else |
| A corporate TLS-intercepting proxy, on the **data** path | The topic, message sizes and timing. **Not your text** — that is a second, independent layer of AES-256-GCM. It cannot forge frames either |
| The same proxy, on the **code** path | **Total compromise, if you loaded the page over the web.** See below |
| The relay operator you are publishing through | Ciphertext, topic, sizes, timing, both IP addresses |
| The other relay operators | That an IP subscribed to a random-looking topic. No messages, since you never publish there |
| GitHub | That you fetched an HTML file once. Never any message content |
| Someone who guesses your topic | Frames they cannot read or forge, which you drop |

### The one that actually matters: run it from a local copy

Protocol cryptography is worthless if the attacker can change the code that performs it. A
proxy that intercepts TLS can rewrite `index.html` on its way to you and read your text
straight out of the textarea — no key material required.

So the strongest configuration is to **take the server out of the trust path**:

1. Save `index.html` to disk on each machine.
2. Open it directly (`file://`). Chrome treats it as a secure context; WebCrypto, X25519,
   compression and the relay connection all work.
3. Verify it matches what is published here:

   ```bash
   # macOS / Linux
   shasum -a 256 index.html

   # Windows
   certutil -hashfile index.html SHA256
   ```

   Compare against the hash in [`SHA256SUMS`](SHA256SUMS).

   Be clear-eyed about what that proves. `SHA256SUMS` is served from the same place as the
   page, so anyone who could tamper with one could tamper with the other; it protects you
   against accidental drift and a *later* change, not against an origin that was already
   hostile when you downloaded it. **The check that does not depend on trusting anyone is
   comparing the two machines against each other** — run the command on the Mac and on the
   VDI and confirm the hashes are identical. That tells you both ends are running the same
   code, whatever that code is.

The header badge tells you which mode you are in. A local copy also means an outage or a
change to the hosted page cannot affect you.

> Chrome does not let a `file://` page read its own bytes, so Pushboard cannot show you its
> own hash in local-copy mode — you have to run the command above. Served over https it
> displays its own SHA-256 in the footer.

### Transience

* Nothing is stored on any server; the relay is told to keep nothing, and this was verified.
* Received text lives in JavaScript memory only. Reload or close the tab and it is gone.
* `localStorage` holds only: your phrase, if you tick *Remember on this device*; the name you
  gave this machine; the two switches; and the learned send pace per relay. Nothing that
  crossed the room is ever written down. **Forget & wipe** removes the phrase and the machine
  name, then reloads.
* **Forget & wipe** asks once, in the page, and needs a second click to go through.
* Private keys exist only in RAM and are discarded when the tab closes.

### “Record now, decrypt later”

There is no archive to harvest — an attacker has to be recording live at the time. Even
then, the ephemeral X25519 exchange means a phrase that leaks *later* does not unlock traffic
captured *earlier*. AES-256 remains sound against Grover's algorithm.

Residual risk: a future quantum computer could break the ECDH half of a recorded session,
which would leave the phrase as the only barrier. If that concerns you, use the **8-word**
option (~83 bits instead of ~62). WebCrypto has no post-quantum KEM, so a real hybrid is not
possible without dependencies, and dependencies would undermine the point of a single
auditable file.

### Honest limitations

* A browser extension with host access, or VDI session recording, defeats any web app.
  Pushboard included.
* `localStorage` holds the phrase in clear text if you ask it to remember.
* All repositories published under `mdenavac.github.io` share one origin, so another page
  there could read that storage. Another reason to prefer the local copy.
* The relays are free public services with no SLA, several of them run by volunteers. That
  is why there are five and why Pushboard moves between them automatically; self-hosting
  ntfy is a drop-in addition and removes the rate limit too.
* Pushboard is deliberately built for **one person with two machines**. It is not a group
  chat and has no multi-user access control beyond the shared phrase.

---

## Why it is paced

Publishing is rate-limited per IP address **per relay**, and that — not the network — is the
dominant failure mode. The limits are specific and published, and Pushboard is built to them
rather than to guesses. The figures below are ntfy.sh's; other relays are self-hosted ntfy
and are generally more relaxed, which is a further reason to have them:

| Limit | Value | What Pushboard does about it |
| --- | --- | --- |
| Burst bucket | 60 requests | Sends at most 8 in a burst, so we never drain it |
| Replenish | 1 request per 5 s | Never sends faster than 1 per 5 s, ever |
| **Daily messages** | **250 per IP** | No periodic heartbeat at all; a day of normal use costs a few dozen |
| Message size | 4096 bytes | Frames capped at 3800; larger bodies would silently become *stored* attachments and break transience |
| Abuse | fail2ban, **1 h ban, up to 4 h** | Moves relay after 3 straight refusals; a circuit breaker stops everything after 12 |

Three of these shaped the design in ways that are not obvious:

**The daily cap kills heartbeats.** A presence ping every two minutes is 720 messages a day
— nearly three times the entire budget, spent saying nothing. So there is no heartbeat.
Pushboard greets on connect, replies when greeted, and re-checks only when you focus the box
you are about to type into. The WebSocket keeps *itself* alive for free; only publishing
costs anything.

**Custom headers cost double.** `Cache: no` is not a CORS-safelisted header, so sending it
forces the browser to make an `OPTIONS` preflight before every `POST` — two requests per
message. The relay sends no `Access-Control-Max-Age`, and Chrome caches preflights for only
five seconds by default, so that cost cannot be amortised. Pushboard passes `?cache=no&
firebase=no` in the query string instead and sets **no headers at all**, which makes the
request safelisted. One request per message. A test asserts the preflight count stays at
zero, because this is exactly the kind of thing a later edit would silently undo.

**Retrying into a wall is how a rate limit becomes a ban.** The relay fronts its limiter
with fail2ban, which bans at the kernel level: connections simply time out, with no HTTP
response to read. Pushback is therefore treated as a signal to *stop*, not to try harder:

* **One backoff, not two.** The token bucket is the only authority on rate. An exponential
  per-frame backoff *on top of* an already-widening bucket multiplies the two and stalls a
  send for minutes. After pushback Pushboard waits exactly one refill interval — "until the
  relay has replenished a token for us".
* **Move, don't insist.** A refusal is a fact about one relay, not about the world. Three in
  a row parks that relay for a minute and the same frame is retried immediately on the next
  one. A daily quota parks it until midnight UTC, since retrying before then cannot succeed.
  Failover has to be quicker than the breaker or it never happens — a frame gives up after a
  fixed number of attempts, and an early version retired the relay so slowly that sends died
  on a dead host while a working one sat unused.
* **A circuit breaker, for when there is nowhere left to go.** Twelve consecutive refusals
  with every relay already parked means a wall, not a bump. Sending stops for five minutes,
  the Send button greys out, and you are told plainly — rather than the app quietly digging
  itself into a four-hour ban.
* **Recovery is measured, not guessed.** `GET /v1/health` is the one endpoint the relay does
  *not* rate-limit, so Pushboard uses it to ask "am I welcome yet?" for free before resuming.
* **The daily spend is counted per relay** and shown in diagnostics, because a silent cliff
  at message 250 is a much worse failure than moving to the next relay at 250.

The rest follows from the same arithmetic:

* **Compression is load-bearing, not an optimisation.** Fewer frames means fewer requests.
  78 KB of logs compresses to four frames.
* **The send rate is learned per relay, not assumed.** Pushback halves the burst window and
  slows the rate; a clean run gradually speeds it back up. The result is stored per host, so
  a machine behind a busy corporate NAT settles on a pace that works there — and what one
  relay taught us is not held against the next.
* **Control frames overtake bulk ones.** Otherwise a large paste would delay a greeting, the
  peer would look offline mid-transfer, and the send would abort for no reason.
* **Delivery is confirmed, never assumed.** The receiver acknowledges; missing frames are
  requested individually and resent; the sender retries its own throttling. You see
  *Sending n/m*, *Pacing*, *Delivered* or an explicit failure — never a silent success.

A one-frame message is instant. A large paste is visibly paced, and says so.

### If sending stops working

Every limit is per **IP address per relay**, and everything behind one office NAT shares
them. Most of the time you will never see this, because Pushboard moves to another relay by
itself and says which one it is using. When it cannot, it names the cause rather than showing
a generic error, and diagnostics lists every relay with its own state and daily spend:

| What you see | What it means | What to do |
| --- | --- | --- |
| *switched to `<host>`* | One relay refused us; the message went via another. | Nothing. This is the system working. |
| *relay pacing us* | Request rate exceeded. Normal on a big paste. | Nothing; it self-corrects. |
| *sending paused, N minutes* | **Every** relay is refusing this network. | Wait; it re-checks each one by itself, for free. |
| *daily limit reached* | Every relay's daily allowance is used up from this network. | Wait for midnight UTC, or use a different network — a phone hotspot has its own IP and works immediately. |

Receiving is unaffected by all of these — only publishing is metered, and you stay
subscribed to every relay throughout.

### If none of the relays work

The built-in list is five independent public ntfy servers, so all five failing at once
almost certainly means the network, not the relays. If your network blocks them all, run
your own — the relay is untrusted by design, so this changes nothing about the security
model:

```bash
docker run -p 80:80 -it binwiederhier/ntfy serve
```

Then edit **two places** in `index.html`: add an entry to the `RELAYS` array near the top of
the script, and add the same host to the `connect-src` list in the CSP `<meta>` tag. Both
must change — the CSP pin is what stops an injected script from sending your text somewhere
else, so it is deliberately not configurable at runtime.

---

## Development

The shipped artifact is `index.html` and has **zero dependencies**. The test harness is the
only thing that needs npm.

```bash
npm install
npm test              # two real Chromium contexts
npm test -- --file    # also exercise local-copy (file://) mode
```

The suite covers pairing, both directions, unicode, markup that must not execute, large and
incompressible pastes, padding boundaries, malformed and forged frames, tampering, replay,
wrong-phrase isolation, reconnection, deliberate frame loss and repair, congestion control,
the circuit breaker, relay failover, request cost, and wipe.

It also covers the experience, because it is load-bearing: that both machines derive an
identical room mark and that different rooms look different, that a rename crosses to the
other side, that sent and received share one timeline in the right order, that an arrival
while the tab is unattended reaches the title and the favicon and does **not** reach the
clipboard, that returning to the tab does put it on the clipboard, and that turning
auto-copy off really turns it off.

**124 tests pass** as of v1.2.0.

**It runs against a local relay** (`test/relay.mjs`, an ntfy-compatible mock with no
dependencies), for two reasons. Hammering a free public service to test our own state
machine is rude, and it gets the runner's IP banned — at which point the tests fail for
reasons that have nothing to do with the code. More importantly, the paths that most need
testing are the ones the real relay will not produce on demand: dropped frames, `429`
storms, and an unreachable host. Exactly one test at the end sends a single small message
over the real `ntfy.sh`, to prove the public path works.

The app accepts a `?relay=` override **only for loopback addresses**, so this test seam can
never be used to redirect a real user's text; a test asserts that a non-loopback override is
refused.

---

## Credits and licence

Word list: [EFF Short Wordlist #1](https://www.eff.org/dice) (1296 words), CC BY 3.0 US.
Relay: [ntfy.sh](https://ntfy.sh), Apache 2.0, self-hostable.

Pushboard itself is released under the MIT licence — see [LICENSE](LICENSE).
