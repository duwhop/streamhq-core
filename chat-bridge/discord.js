// ═══════════════════════════════════════════════════════════
// DISCORD — "WE'RE LIVE" ANNOUNCEMENTS
// ═══════════════════════════════════════════════════════════
// Posts one message to a Discord channel when a stream starts,
// saying who is live, what they are streaming and where to watch.
//
// Who is live is the streamer name typed in the control page, or else
// STREAMER_NAME, or else the Twitch channel. It is never a Discord name.
//
// What they are streaming comes from, in this order:
//   1. The title and category typed in the control page
//   2. The scheduled event the stream belongs to (title only)
//   3. The channel's current title and category on Twitch
//
// DISCORD_WEBHOOK_URL is a secret: anyone who has it can post in
// the channel. It is never logged or sent to the browser.
// ═══════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');

const CONFIRM_MS = 20_000;           // How long a stream must be up before it is announced
const REJOIN_MS = 10 * 60_000;       // A stream that comes back within this is the same stream
const SCHEDULE_WINDOW_MS = 30 * 60_000;
const SAVE_EVERY_MS = 60_000;
const STALE_STATS_MS = 30_000;
const TEST_COOLDOWN_MS = 30_000;
const MAX_ATTEMPTS = 5;
const NAME_MAX = 80;
const GUESTS_MAX = 10;
const GUEST_MAX = 40;
const TITLE_MAX = 140;
const CATEGORY_MAX = 100;

const SITE_NAMES = {
  'twitch.tv': 'Twitch', 'youtube.com': 'YouTube', 'youtu.be': 'YouTube', 'kick.com': 'Kick',
  'facebook.com': 'Facebook', 'fb.watch': 'Facebook', 'instagram.com': 'Instagram', 'tiktok.com': 'TikTok',
};

// ── Text ─────────────────────────────────────

function cleanText(value, max) {
  const text = typeof value === 'string' ? value : '';
  return Array.from(text.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

const escapeMarkdown = (text) => text.replace(/[\\*_~`|>#[\]()]/g, '\\$&');

// Names go in the part of the message that can ping people. An invisible space
// after "@" stops a typed "@everyone" from working, even when DISCORD_MENTION is on.
const escapeName = (text) => escapeMarkdown(text).replace(/@/g, '@\u200b');

/** "@one, two" to ['one', 'two'] */
function parseGuests(value) {
  const names = (typeof value === 'string' ? value : '').split(',')
    .map((name) => cleanText(cleanText(name, 200).replace(/^@+/, ''), GUEST_MAX)).filter(Boolean);
  return [...new Set(names)].slice(0, GUESTS_MAX);
}

// ── Configuration ────────────────────────────

function parseWebhookUrl(value) {
  try {
    const url = new URL(value);
    const isDiscord = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test(url.hostname);
    if (url.protocol !== 'https:' || !isDiscord) return null;
    if (!/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)) return null;
    url.searchParams.set('wait', 'true'); // Makes Discord report whether the message was really posted
    return url.href;
  } catch { return null; }
}

function parseLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.replace(/^(?:www|m)\./, '');
    return { label: SITE_NAMES[host] || host, url: url.href.replace(/\)/g, '%29') };
  } catch { return null; }
}

function parseMention(value) {
  if (value === 'everyone' || value === 'here') return { text: `@${value} `, allowed: { parse: ['everyone'] } };
  if (/^\d+$/.test(value)) return { text: `<@&${value}> `, allowed: { parse: [], roles: [value] } };
  return { text: '', allowed: { parse: [] } };
}

function configFromEnv(env) {
  const get = (key) => (env[key] || '').trim();
  const channel = get('TWITCH_CHANNEL').replace(/^#/, '');
  const twitchChannel = channel === 'your_twitch_channel' ? '' : channel;
  const problems = [];

  const webhookUrl = get('DISCORD_WEBHOOK_URL') ? parseWebhookUrl(get('DISCORD_WEBHOOK_URL')) : null;
  if (get('DISCORD_WEBHOOK_URL') && !webhookUrl) problems.push('DISCORD_WEBHOOK_URL is not a Discord webhook address');

  const mention = get('DISCORD_MENTION').replace(/^@/, '');
  if (mention && !/^(?:everyone|here|\d+)$/.test(mention)) problems.push('DISCORD_MENTION must be everyone, here or a role ID');

  const links = [];
  if (twitchChannel && get('TWITCH_ENABLED') === 'true') links.push(parseLink(`https://www.twitch.tv/${encodeURIComponent(twitchChannel)}`));
  for (const value of get('DISCORD_WATCH_LINKS').split(',').map((s) => s.trim()).filter(Boolean)) {
    const link = parseLink(value);
    if (!link) problems.push('DISCORD_WATCH_LINKS must be full addresses, separated by commas');
    else if (!links.some((l) => l.url === link.url)) links.push(link);
  }

  return {
    webhookUrl,
    problems: [...new Set(problems)],
    streamerName: cleanText(get('STREAMER_NAME') || twitchChannel, NAME_MAX),
    mention: parseMention(mention),
    links,
    twitch: {
      channel: twitchChannel.toLowerCase(),
      clientId: get('TWITCH_CLIENT_ID'),
      clientSecret: get('TWITCH_CLIENT_SECRET'),
      chatToken: get('TWITCH_OAUTH_TOKEN').replace(/^oauth:/, ''),
    },
    file: path.join(env.ANALYTICS_DIR || '/recordings', 'discord.json'),
  };
}

// ── Twitch title and category ────────────────

async function fetchTwitchInfo({ channel, clientId, clientSecret, chatToken }, fetchImpl) {
  if (!channel) return null;
  const getJson = async (url, options = {}) => {
    const res = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Twitch answered ${res.status}`);
    return res.json();
  };

  let token;
  let id;
  if (clientId && clientSecret) {
    const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' });
    token = (await getJson('https://id.twitch.tv/oauth2/token', { method: 'POST', body })).access_token;
    id = clientId;
  } else if (chatToken) {
    // The chat bot's token works too, together with the client ID it was made for
    token = chatToken;
    id = (await getJson('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${chatToken}` } })).client_id;
  } else return null;

  const headers = { Authorization: `Bearer ${token}`, 'Client-Id': id };
  const user = (await getJson(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(channel)}`, { headers })).data?.[0];
  if (!user) throw new Error('Twitch does not know this channel');
  const info = (await getJson(`https://api.twitch.tv/helix/channels?broadcaster_id=${user.id}`, { headers })).data?.[0];
  return info ? { title: cleanText(info.title, TITLE_MAX), category: cleanText(info.game_name, CATEGORY_MAX) } : null;
}

// ── Message ──────────────────────────────────

function buildMessage(config, { streamerName = config.streamerName, guests = [], title, category, startedAt, test }) {
  const featuring = guests.length ? ` ft ${guests.map((g) => `**${escapeName(g)}**`).join(', ')}` : '';
  const who = `**${escapeName(streamerName) || 'The stream'}**${featuring}`;
  const embed = { color: 0xef4444 };
  if (title) embed.title = escapeMarkdown(title).slice(0, 256);
  if (category) embed.description = `Streaming **${escapeMarkdown(category)}**`;
  if (config.links.length) {
    if (title) embed.url = config.links[0].url;
    let watch = '';
    for (const { label, url } of config.links) {
      const next = `${watch}${watch ? ' · ' : ''}[${label}](${url})`;
      if (next.length <= 1024) watch = next;
    }
    if (watch) embed.fields = [{ name: 'Watch', value: watch }];
  }
  if (startedAt) embed.timestamp = new Date(startedAt).toISOString();

  const message = {
    content: test
      ? `🧪 Test from StreamHQ. When a stream starts, this will say: 🔴 ${who} is live!`
      : `${config.mention.text}🔴 ${who} is live!`,
    allowed_mentions: test ? { parse: [] } : config.mention.allowed,
  };
  if (embed.title || embed.description || embed.fields) message.embeds = [embed];
  return message;
}

// ── Announcer ────────────────────────────────

/** `getEvents` returns the scheduler's events. `fetchImpl` and `now` are replaced in tests. */
function createDiscord(env, { getEvents = () => [], fetchImpl = fetch, now = Date.now } = {}) {
  const config = configFromEnv(env);
  config.problems.forEach((p) => console.error(`[Discord] ${p}`));

  // Kept on disk, so restarting the bridge mid-stream doesn't announce it again
  let saved = { open: false, done: false, lastLiveAt: 0, streamerName: '', title: '', category: '', guests: [], setAt: {} };
  let lastSave = 0;
  let live = false;
  let attempts = 0;
  let nextAttemptAt = 0;
  let busy = false;
  let webhookRejected = false;
  let lastTestAt = -Infinity;
  let lastResult = null;

  try {
    if (fs.existsSync(config.file)) saved = { ...saved, ...JSON.parse(fs.readFileSync(config.file, 'utf8')) };
  } catch (e) { console.error('[Discord] Load error:', e.message); }

  function save() {
    lastSave = now();
    try {
      fs.writeFileSync(`${config.file}.tmp`, JSON.stringify(saved, null, 2));
      fs.renameSync(`${config.file}.tmp`, config.file);
    } catch (e) { console.error('[Discord] Save error:', e.message); }
  }

  function finishStream() {
    // What was typed was for the stream that just ended, except anything typed since.
    // It is kept if the stream was too short to be announced, such as a quick test.
    if (saved.done || !config.webhookUrl || webhookRejected) {
      for (const [field, empty] of [['title', ''], ['category', ''], ['guests', []]]) {
        if ((saved.setAt[field] || 0) <= saved.lastLiveAt) saved[field] = empty;
      }
    }
    saved.open = false;
    saved.done = false;
    save();
  }

  // The name typed in the control page wins over the one in .env, and stays until it is changed
  const streamerName = () => saved.streamerName || config.streamerName;

  function report(ok, message) {
    lastResult = { ok, message, at: now() };
    console[ok ? 'log' : 'error'](`[Discord] ${message}`);
  }

  /** Returns 'sent', 'failed' (don't try again) or the number of ms to wait before trying again. */
  async function post(message, successText) {
    let res;
    try {
      res = await fetchImpl(config.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      if (e.name === 'TimeoutError') {
        // It may have been posted, and trying again could post it twice
        report(false, 'Discord did not answer in time, so the message may not have been posted.');
        return 'failed';
      }
      report(false, 'Could not reach Discord.');
      return 15_000;
    }
    if (res.ok) { report(true, successText); return 'sent'; }
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      report(false, 'Discord asked to slow down.');
      return (Number(body.retry_after ?? res.headers.get('retry-after')) || 15) * 1000;
    }
    if (res.status >= 500) { report(false, `Discord had a problem (${res.status}).`); return 15_000; }
    if ([401, 403, 404].includes(res.status)) {
      webhookRejected = true; // Discord blocks senders that keep using a deleted webhook
      report(false, 'Discord no longer accepts this webhook. Make a new one, update DISCORD_WEBHOOK_URL and restart.');
    } else report(false, `Discord refused the message (${res.status}).`);
    return 'failed';
  }

  async function streamInfo(startedAt) {
    let { title, category } = saved;
    if (!title) {
      const event = getEvents()
        .filter((e) => e.status !== 'cancelled' && Math.abs(e.startTime - startedAt) <= SCHEDULE_WINDOW_MS)
        .sort((a, b) => Math.abs(a.startTime - startedAt) - Math.abs(b.startTime - startedAt))[0];
      if (event) title = cleanText(event.title, TITLE_MAX);
    }
    if (!title || !category) {
      try {
        const twitch = await fetchTwitchInfo(config.twitch, fetchImpl);
        title = title || twitch?.title || '';
        category = category || twitch?.category || '';
      } catch (e) { console.warn('[Discord] Could not get the title from Twitch:', e.message); }
    }
    return { streamerName: streamerName(), guests: saved.guests, title, category };
  }

  /** Call after every relay check. */
  async function tick(stats) {
    const t = now();
    if (!stats || t - stats.checkedAt > STALE_STATS_MS) return; // Relay unreachable: we don't know
    live = stats.live;

    if (!live) {
      if (saved.open && t - saved.lastLiveAt > REJOIN_MS) finishStream();
      return;
    }

    const startedAt = t - (stats.publishingForMs || 0);
    if (saved.open && startedAt - saved.lastLiveAt > REJOIN_MS) finishStream();
    if (!saved.open) { saved.open = true; attempts = 0; nextAttemptAt = 0; }
    saved.lastLiveAt = t;
    if (t - lastSave > SAVE_EVERY_MS) save();

    if (!config.webhookUrl || webhookRejected || saved.done || busy) return;
    if (t - startedAt < CONFIRM_MS || t < nextAttemptAt) return;

    busy = true;
    try {
      const info = await streamInfo(startedAt);
      const result = await post(buildMessage(config, { ...info, startedAt }), 'Announced the stream.');
      attempts += 1;
      if (typeof result === 'number' && attempts < MAX_ATTEMPTS) {
        nextAttemptAt = now() + Math.max(result, 15_000 * 2 ** (attempts - 1));
      } else {
        saved.done = true;
        save();
      }
    } finally { busy = false; }
  }

  /** Changes only the fields it is given. */
  function setInfo({ streamerName: name, title, category, guests }) {
    const set = (field, value) => { saved[field] = value; saved.setAt[field] = now(); };
    if (name !== undefined) set('streamerName', cleanText(name, NAME_MAX));
    if (title !== undefined) set('title', cleanText(title, TITLE_MAX));
    if (category !== undefined) set('category', cleanText(category, CATEGORY_MAX));
    if (guests !== undefined) set('guests', parseGuests(guests));
    save();
  }

  function status() {
    return {
      configured: !!config.webhookUrl,
      problems: config.problems,
      live,
      announced: saved.open && saved.done,
      streamerName: streamerName(),
      title: saved.title,
      category: saved.category,
      guests: saved.guests.join(', '),
      lastResult,
    };
  }

  function sendJson(res, code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function sendTest(res) {
    if (!config.webhookUrl) return sendJson(res, 400, { error: 'Set DISCORD_WEBHOOK_URL in chat-bridge/.env first.' });
    if (webhookRejected) return sendJson(res, 502, { error: lastResult.message });
    if (now() - lastTestAt < TEST_COOLDOWN_MS) return sendJson(res, 429, { error: 'Wait 30 seconds between tests.' });
    lastTestAt = now();
    const info = await streamInfo(now());
    const result = await post(buildMessage(config, { ...info, test: true }), 'Test message posted.');
    return result === 'sent' ? sendJson(res, 200, status()) : sendJson(res, 502, { error: lastResult.message });
  }

  // Answers the /dashboard/discord routes. Returns true if it handled the request.
  function handleRoute(req, res) {
    const route = `${req.method} ${req.url.split('?')[0]}`;
    if (route === 'GET /dashboard/discord') sendJson(res, 200, status());
    else if (route === 'POST /dashboard/discord/test') {
      sendTest(res).catch((e) => { console.error('[Discord] Test error:', e.message); sendJson(res, 500, { error: 'Something went wrong.' }); });
    } else if (route === 'POST /dashboard/discord') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      req.on('end', () => {
        try { setInfo(JSON.parse(body)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
        sendJson(res, 200, status());
      });
    } else return false;
    return true;
  }

  const summary = !config.webhookUrl ? '⬜ disabled' : `✅ ${config.links.length} watch link(s)`;
  return { tick, status, setInfo, handleRoute, summary };
}

/** Whether something is streaming to the relay, and for how long, from nginx-rtmp's /stat page. */
function parsePublisher(xml) {
  // nginx-rtmp writes an empty <publishing/> tag in the stream and in the client that sends it
  const live = /<publishing\s*\/?>/.test(xml);
  const client = (xml.match(/<client>[\s\S]*?<\/client>/g) || []).find((block) => /<publishing\s*\/?>/.test(block));
  return { live, publishingForMs: parseInt(client?.match(/<time>(\d+)<\/time>/)?.[1] || '0', 10) };
}

module.exports = { createDiscord, parsePublisher, configFromEnv, buildMessage };
