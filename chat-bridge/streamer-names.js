// ═══════════════════════════════════════════════════════════
// STREAMER NAMES
// ═══════════════════════════════════════════════════════════
// The names you stream under, each with its own channels, and
// which one you are streaming as right now. Shared by everything
// that depends on it, such as chat and Discord announcements.
//
// The active name is, in this order:
//   1. The one picked by hand, until that stream ends
//   2. The one whose relay name, name or Twitch channel matches the
//      relay application that OBS is streaming to
//   3. The last one used
//
// The stream name OBS sends can be a secret key, so it is never read.
//
// Without a saved list there is one name, made from chat-bridge/.env.
// ═══════════════════════════════════════════════════════════

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REJOIN_MS = 10 * 60_000; // A stream that comes back within this is the same stream
const MISSING_MS = 60_000;    // One relay worker doesn't show the others' streams, so a stream can seem gone briefly
const MAX_NAMES = 20;
const MAX_LINKS = 10;

// ── Text ─────────────────────────────────────

function cleanText(value, max) {
  const text = typeof value === 'string' ? value : '';
  return Array.from(text.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

function isWebAddress(value) {
  try { return ['https:', 'http:'].includes(new URL(value).protocol); } catch { return false; }
}

/** The channel from "@name", "name" or a pasted address such as "https://www.twitch.tv/name". */
function channelFrom(value) {
  const text = cleanText(value, 200);
  const inAddress = /^(?:https?:\/\/)?(?:www\.|m\.)?(?:twitch\.tv|youtube\.com|kick\.com)\/(?:channel\/)?([^/?#]+)/i.exec(text);
  return inAddress ? inAddress[1] : text;
}

// ── Relay ────────────────────────────────────

/** The relay applications being streamed to, from nginx-rtmp's /stat page. */
function parsePublishers(xml) {
  const blocks = (text, tag) => text.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g')) || [];
  const first = (text, tag) => text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? '';
  // nginx-rtmp writes an empty <publishing/> tag in the stream and in the client that sends it
  const isPublishing = (block) => /<publishing\s*\/?>/.test(block);
  return blocks(xml, 'application').flatMap((application) => {
    const app = first(application, 'name');
    return blocks(application, 'stream').filter(isPublishing).map((stream) => {
      const client = blocks(stream, 'client').find(isPublishing) || '';
      return { app, forMs: parseInt(first(client, 'time') || '0', 10) };
    });
  });
}

// ── The list ─────────────────────────────────

function cleanEntry(input) {
  const name = cleanText(input?.name, 80);
  if (!name) throw new Error('Every entry needs a name.');
  const check = (value, pattern, what) => {
    if (value && !pattern.test(value)) throw new Error(`${name}: ${what}`);
    return value;
  };
  const youtube = channelFrom(input.youtube);
  const links = (Array.isArray(input.links) ? input.links : String(input.links || '').split(','))
    .map((link) => cleanText(link, 300)).filter(Boolean);
  if (links.length > MAX_LINKS || !links.every(isWebAddress)) {
    throw new Error(`${name}: other links must be full addresses, separated by commas.`);
  }
  return {
    id: /^[\w-]{1,40}$/.test(input.id || '') ? input.id : crypto.randomBytes(6).toString('hex'),
    name,
    relayName: cleanText(input.relayName, 80),
    twitch: check(channelFrom(input.twitch).replace(/^[@#]/, ''), /^\w{1,25}$/, 'the Twitch channel should look like yourname.'),
    youtube: check(/^UC[\w-]{22}$/.test(youtube) || !youtube ? youtube : `@${youtube.replace(/^@/, '')}`,
      /^(?:UC[\w-]{22}|@[\p{L}\p{N}_.·-]{1,60})$/u, 'the YouTube channel should look like @yourname.'),
    kick: check(channelFrom(input.kick).replace(/^@/, ''), /^[\w-]{1,40}$/, 'the Kick channel should look like yourname.'),
    kickChatroomId: check(cleanText(String(input.kickChatroomId ?? ''), 20), /^\d+$/, 'the Kick chatroom ID should be a number.'),
    links,
  };
}

function cleanList(list) {
  if (!Array.isArray(list) || list.length > MAX_NAMES) throw new Error(`Send a list of up to ${MAX_NAMES} names.`);
  const entries = list.map(cleanEntry);
  for (const field of ['id', 'name']) {
    if (new Set(entries.map((e) => e[field].toLowerCase())).size < entries.length) throw new Error('Two entries have the same name.');
  }
  return entries;
}

/** One entry from the settings that existed before there was a list. */
function entryFromEnv(env) {
  const get = (key) => (env[key] || '').trim();
  const enabled = (platform, value) => (get(`${platform}_ENABLED`) === 'true' ? value : '');
  const twitch = get('TWITCH_CHANNEL').replace(/^[@#]/, '');
  const channel = twitch === 'your_twitch_channel' ? '' : twitch;
  return {
    id: 'default',
    name: cleanText(get('STREAMER_NAME') || channel, 80),
    relayName: '',
    twitch: enabled('TWITCH', channel),
    youtube: enabled('YOUTUBE', get('YOUTUBE_CHANNEL')),
    kick: '',
    kickChatroomId: enabled('KICK', get('KICK_CHANNEL_ID')),
    links: get('DISCORD_WATCH_LINKS').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

// ── Names ────────────────────────────────────

/** `now` is replaced in tests. */
function createStreamerNames(env, { now = Date.now } = {}) {
  const file = path.join(env.ANALYTICS_DIR || '/recordings', 'streamer-names.json');
  const fallback = entryFromEnv(env);
  const listeners = new Set();
  let saved = { names: [], pickedId: null, pickedFor: null, lastId: null, lastLiveAt: 0 };
  let lastTickAt = 0;
  let publisher = null; // What is being streamed now: { app, forMs, seenAt, entryId }

  try {
    if (fs.existsSync(file)) saved = { ...saved, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) { console.error('[Names] Load error:', e.message); }

  function save() {
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(saved, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) { console.error('[Names] Save error:', e.message); }
  }

  const list = () => (saved.names.length ? saved.names : [fallback]);
  const byId = (id) => list().find((entry) => entry.id === id);

  function match(app) {
    for (const field of ['relayName', 'name', 'twitch']) {
      const entry = list().find((e) => e[field].toLowerCase() === app.toLowerCase());
      if (entry) return entry.id;
    }
    return null;
  }

  function active() {
    const picked = byId(saved.pickedId);
    if (picked) return { entry: picked, source: 'picked', picked: picked.id };
    const streaming = publisher && byId(publisher.entryId);
    if (streaming) return { entry: streaming, source: 'stream', picked: '' };
    return { entry: byId(saved.lastId) || list()[0], source: 'last', picked: '' };
  }

  const snapshot = ({ entry, picked }) => JSON.stringify([entry.id, picked, list()]);
  const describe = ({ entry, source }) => `${entry.name || 'an unnamed channel'} (${source})`;
  let announced = snapshot(active());
  let described = '';

  function changed() {
    const current = active();
    const text = snapshot(current);
    if (text === announced) return;
    announced = text;
    if (describe(current) !== described) {
      described = describe(current);
      console.log(`[Names] Streaming as ${described}`);
    }
    for (const listener of listeners) {
      try { listener(current); } catch (e) { console.error('[Names] Listener error:', e.message); }
    }
  }

  function dropPick() { saved.pickedId = null; saved.pickedFor = null; }

  /** Call after every relay check that got an answer, with parsePublishers' result. */
  function tick(publishers) {
    const before = JSON.stringify([saved.pickedId, saved.pickedFor, saved.lastId]);
    lastTickAt = now();
    const found = publishers
      .map(({ app, forMs }) => ({ app, forMs, seenAt: now(), entryId: match(app) }))
      .sort((a, b) => b.forMs - a.forMs);
    const known = found.filter((p) => p.entryId);
    const candidates = known.length ? known : found;
    const current = candidates.find((p) => p.app === publisher?.app);
    // Started after the current stream was last seen, so it replaced it
    const next = candidates.find((p) => !publisher || now() - p.forMs > publisher.seenAt);
    if (current || next) publisher = current || next;
    else if (publisher && now() - publisher.seenAt > MISSING_MS) publisher = candidates[0] || null;

    if (publisher?.seenAt === now()) {
      if (saved.pickedId) {
        // A pick is for one stream, so it ends when something else starts
        if (saved.pickedFor && (saved.pickedFor !== publisher.app || now() - publisher.forMs - saved.lastLiveAt > REJOIN_MS)) dropPick();
        else saved.pickedFor = publisher.app;
      }
      saved.lastLiveAt = now();
      saved.lastId = active().entry.id;
    } else if (!publisher && saved.pickedFor && now() - saved.lastLiveAt > REJOIN_MS) dropPick();

    if (JSON.stringify([saved.pickedId, saved.pickedFor, saved.lastId]) !== before) save();
    changed();
  }

  function setList(names) {
    saved.names = cleanList(names);
    if (!byId(saved.pickedId)) dropPick();
    if (publisher) publisher.entryId = match(publisher.app);
    save();
    changed();
  }

  /** An empty id goes back to following the stream. */
  function pick(id) {
    if (id && !byId(id)) throw new Error('That name is not in the list.');
    saved.pickedId = id || null;
    saved.pickedFor = id && publisher ? publisher.app : null;
    save();
    changed();
  }

  function status() {
    const { entry, source, picked } = active();
    return {
      names: list(),
      fromSettings: !saved.names.length,
      activeId: entry.id,
      picked,
      source,
      live: !!publisher,
    };
  }

  // Answers the /dashboard/names routes. Returns true if it handled the request.
  function handleRoute(req, res) {
    const route = `${req.method} ${req.url.split('?')[0]}`;
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const actions = {
      'POST /dashboard/names': (body) => setList(body.names),
      'POST /dashboard/names/active': (body) => pick(body.id),
    };
    if (route === 'GET /dashboard/names') { send(200, status()); return true; }
    if (!Object.hasOwn(actions, route)) return false;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 100_000) req.destroy();
    });
    req.on('end', () => {
      try { actions[route](JSON.parse(body)); } catch (e) {
        return send(400, { error: e instanceof SyntaxError || e instanceof TypeError ? 'Invalid request' : e.message });
      }
      send(200, status());
    });
    return true;
  }

  return {
    list,
    active,
    /** What the last check saw being streamed, or null: { app, forMs }. */
    publisher: () => (publisher?.seenAt === lastTickAt ? publisher : null),
    /** Calls the listener with active()'s result when the active name, the pick or the list changes. */
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    tick, setList, pick, status, handleRoute,
  };
}

module.exports = { createStreamerNames, parsePublishers, cleanText };
