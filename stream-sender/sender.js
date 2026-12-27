// ═══════════════════════════════════════════════════════════
// STREAM SENDER
// ═══════════════════════════════════════════════════════════
// Keeps the stream keys and sends each running stream to its platforms.
//
//   OBS ──► relay (application "live") ──► one copy per platform
//
// It runs on its own so that restarting the chat bridge doesn't cut off a
// stream. Every platform gets its own copy, so one that is switched on, off
// or fails doesn't touch the others.
//
// Each streaming name has a private OBS key. The relay asks here whether a
// key is right, and the stream then runs under the name's ID, so the key
// doesn't show up on the relay's stats page.
//
// Only the relay and the chat bridge can reach this service. Platform keys
// can be saved here but are never sent back out.
// ═══════════════════════════════════════════════════════════

const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { PLATFORMS, checkUrl, checkKey } = require('./platforms');
const { Push } = require('./push');

const PORT = parseInt(process.env.SENDER_PORT || '9092', 10);
const FILE = path.join(process.env.KEYS_DIR || '/data', 'stream-keys.json');
const RELAY_STAT_URL = process.env.RELAY_STAT_URL || 'http://rtmp-relay:8080/stat';
const RELAY_RTMP_URL = process.env.RELAY_RTMP_URL || 'rtmp://rtmp-relay/live';
const BRIDGE_HOST = process.env.BRIDGE_HOST || 'chat-bridge';
const ALLOW_LOCAL = process.env.ALLOW_LOCAL_DESTINATIONS === 'true';
const CHECK_MS = 2000;
const ID = /^[\w-]{1,40}$/;

// ── Saved keys ───────────────────────────────

// A damaged file stops the start, so that saving can't replace keys that could still be recovered
const accounts = new Map(fs.existsSync(FILE) ? Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')).accounts) : []);

function save() {
  const temporary = `${FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ accounts: Object.fromEntries(accounts) }), { mode: 0o600 });
  fs.renameSync(temporary, FILE);
}

function account(id) {
  if (!accounts.has(id)) accounts.set(id, { obsKey: crypto.randomBytes(24).toString('hex'), platforms: {} });
  return accounts.get(id);
}

function sameText(a, b) {
  const digest = (text) => crypto.createHash('sha256').update(text).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// ── Running streams ──────────────────────────

let live = [];
let relayOk = false;
const pushes = new Map(); // "id/platform" → Push

function parseLive(xml) {
  const blocks = (text, tag) => text.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g')) || [];
  const first = (text, tag) => text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? '';
  const isPublishing = (block) => /<publishing\s*\/?>/.test(block);
  const application = blocks(xml, 'application').find((block) => first(block, 'name') === 'live') || '';
  return blocks(application, 'stream').filter(isPublishing).map((stream) => ({
    id: first(stream, 'name'),
    forMs: Number(first(blocks(stream, 'client').find(isPublishing) || '', 'time')),
    kbps: Math.round(Number(first(stream, 'bw_in')) / 1000),
    video: first(stream, 'width') && `${first(stream, 'width')}x${first(stream, 'height')}`,
  }));
}

/** Starts and stops copies until they match what is live and switched on. */
function reconcile() {
  const wanted = new Map();
  for (const { id } of live) {
    for (const [platform, target] of Object.entries(accounts.get(id)?.platforms || {})) {
      if (target.on && target.key) wanted.set(`${id}/${platform}`, { id, platform, target });
    }
  }
  for (const [name, push] of pushes) {
    const target = wanted.get(name)?.target;
    if (target?.url === push.url && target.key === push.key) continue;
    push.stop();
    pushes.delete(name);
    console.log(`[Sender] ${name}: stopped`);
  }
  for (const [name, { id, target }] of wanted) {
    if (pushes.has(name)) continue;
    console.log(`[Sender] ${name}: starting`);
    pushes.set(name, new Push({
      source: `${RELAY_RTMP_URL}/${id}`,
      url: target.url,
      key: target.key,
      onLive: () => {
        console.log(`[Sender] ${name}: live`);
        if (target.usedAt) return;
        target.usedAt = Date.now();
        save();
      },
    }));
  }
}

async function check() {
  try {
    const response = await fetch(RELAY_STAT_URL, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    live = parseLive(await response.text());
    relayOk = true;
    reconcile();
  } catch (e) {
    // Copies that are running carry on, because they may still be fine
    if (relayOk) console.error('[Sender] The relay is not answering:', e.message);
    relayOk = false;
  }
  setTimeout(check, CHECK_MS);
}

// ── Questions from the relay ─────────────────

const ownAddresses = () => Object.values(os.networkInterfaces()).flat().map((entry) => entry.address);

async function isBridge(address) {
  try { return (await dns.lookup(BRIDGE_HOST, { all: true })).some((entry) => entry.address === address); } catch { return false; }
}

/** The status to answer with, and for the right OBS key the ID to stream under. */
async function answerRelay(query) {
  const name = query.get('name') || '';
  const from = query.get('addr') || '';
  if (query.get('call') === 'play') return { code: ownAddresses().includes(from) || await isBridge(from) ? 200 : 403 };
  if (query.get('call') !== 'publish') return { code: 403 };
  for (const [id, { obsKey }] of accounts) if (sameText(name, obsKey)) return { code: 302, id };
  // Playback and the browser studio publish from the bridge under the ID itself
  return { code: ID.test(name) && await isBridge(from) ? 200 : 403 };
}

// ── Requests from the bridge ─────────────────

function state() {
  const describe = (id, platform, { url, key, on, savedAt, usedAt }) => ({
    url, on, savedAt, usedAt, hasKey: !!key, ...(pushes.get(`${id}/${platform}`)?.status() || { state: 'idle', message: '', kbps: 0, liveSince: null }),
  });
  return {
    platforms: PLATFORMS,
    relayOk,
    live,
    accounts: Object.fromEntries([...accounts].map(([id, { platforms }]) => [id, {
      platforms: Object.fromEntries(Object.entries(platforms).map(([platform, target]) => [platform, describe(id, platform, target)])),
    }])),
  };
}

async function savePlatform(id, platform, input) {
  const before = accounts.get(id)?.platforms[platform] || { url: PLATFORMS[platform].url, key: '', on: false };
  const target = { ...before };
  if (input.url !== undefined && String(input.url).trim() !== before.url) {
    target.url = await checkUrl(input.url, { allowLocal: ALLOW_LOCAL });
    // A saved key only ever goes to the server it was saved for
    if (target.url !== before.url && before.key && !input.key) throw new Error('Paste the key again when you change the server address.');
  }
  if (input.key) Object.assign(target, { key: checkKey(input.key), savedAt: Date.now(), usedAt: null });
  if (input.on !== undefined) target.on = input.on === true;
  if (target.on && !target.url) throw new Error(`Add the server address from ${PLATFORMS[platform].label} first.`);
  if (target.on && !target.key) throw new Error(`Add your ${PLATFORMS[platform].label} key first.`);
  account(id).platforms[platform] = target;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 10_000) reject(new Error('That is too long.'));
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        if (!data || typeof data !== 'object') throw new Error();
        resolve(data);
      } catch { reject(new Error('Invalid request')); }
    });
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const send = (code, data, headers = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(data));
  };
  if (url.pathname === '/hook') {
    const { code, id } = await answerRelay(url.searchParams);
    return send(code, {}, id ? { Location: id } : {});
  }
  if (url.pathname === '/health') return send(200, { status: 'ok' });
  if (url.pathname === '/state' && req.method === 'GET') return send(200, state());

  const [, id, what, platform] = /^\/accounts\/([\w-]{1,40})(?:\/(obs-key|platforms)(?:\/(\w+))?)?$/.exec(url.pathname) || [];
  const action = `${req.method} ${what || ''}`;
  if (!id || (what === 'platforms') !== !!platform || (platform && !Object.hasOwn(PLATFORMS, platform))) return send(404, { error: 'Not found' });
  try {
    if (action === 'POST obs-key') {
      const { renew } = await readJson(req);
      if (renew && accounts.has(id)) accounts.get(id).obsKey = crypto.randomBytes(24).toString('hex');
      const { obsKey } = account(id);
      save();
      return send(200, { obsKey });
    }
    if (action === 'POST platforms') await savePlatform(id, platform, await readJson(req));
    else if (action === 'DELETE platforms') delete accounts.get(id)?.platforms[platform];
    else if (action === 'DELETE ') accounts.delete(id);
    else return send(404, { error: 'Not found' });
    save();
  } catch (e) {
    return send(400, { error: e.message });
  }
  reconcile();
  return send(200, state());
}

function main() {
  http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('[Sender] Request failed:', e.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }).listen(PORT, () => console.log(`[Sender] Ready, ${accounts.size} streaming names with keys`));
  const stop = () => {
    for (const push of pushes.values()) push.stop();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  check();
}

main();
