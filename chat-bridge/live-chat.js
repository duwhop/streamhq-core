// ═══════════════════════════════════════════════════════════
// LIVE CHAT
// ═══════════════════════════════════════════════════════════
// Reads chat from YouTube, Kick, Facebook and Instagram, and keeps one
// recent feed for every platform. Twitch is connected in chat-bot-bridge.js
// and uses the same feed.
// ═══════════════════════════════════════════════════════════

const crypto = require('crypto');
const WebSocket = require('ws');

const HISTORY_SIZE = 200;
const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
const GRAPH_API = 'https://graph.facebook.com/v25.0';
const KICK_CONNECTION_API = 'https://web.kick.com/api/v1/realtime/connection';
// Used when Kick's connection details can't be looked up. Kick changes these.
const KICK_FALLBACK = { app_key: '34bf7a0ff419a2a775b9', cluster: 'us2' };

// ═══════════════════════════════════════════
// FEED (one list, in the order messages were sent)
// ═══════════════════════════════════════════
function createFeed({ now = Date.now, size = HISTORY_SIZE } = {}) {
  const startedAt = now();
  const history = [];
  const seen = new Set();
  let counter = 0;

  return {
    history: () => history.slice(),

    // Returns the stored message, or null for an empty message or a repeat
    add({ platform, username, message, id, sentAt }) {
      const text = String(message ?? '').trim();
      if (!text) return null;

      const key = id ? `${platform}:${id}` : `${platform}:local-${startedAt}-${++counter}`;
      if (seen.has(key)) return null;
      seen.add(key);
      if (seen.size > 5000) seen.delete(seen.values().next().value);

      const receivedAt = now();
      const parsed = typeof sentAt === 'number' ? sentAt : Date.parse(sentAt);
      const entry = {
        id: key,
        platform,
        username: String(username || 'Unknown'),
        message: text,
        timestamp: Number.isFinite(parsed) ? Math.min(parsed, receivedAt) : receivedAt,
      };

      let at = history.length;
      while (at > 0 && history[at - 1].timestamp > entry.timestamp) at--;
      history.splice(at, 0, entry);
      if (history.length > size) history.shift();

      // Sent before this server started: show it, but don't act on it again
      return { ...entry, old: entry.timestamp < startedAt };
    },
  };
}

// ═══════════════════════════════════════════
// PLATFORM READERS
// ═══════════════════════════════════════════
// onMessage(platform, username, text, { id, sentAt })
// onStatus(platform, status, detail)
function startChatReaders(env, { onMessage, onStatus, fetch = globalThis.fetch, Socket = WebSocket }) {
  const timers = new Set();
  const sockets = new Set();
  let stopped = false;

  const later = (fn, ms) => {
    if (stopped) return;
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer);
  };

  async function getJson(url, params, options = {}) {
    const query = params ? `?${new URLSearchParams(params)}` : '';
    const res = await fetch(url + query, { signal: AbortSignal.timeout(15000), ...options });
    const data = await res.json();
    if (data.error) {
      const err = new Error(data.error.message || `HTTP ${res.status}`);
      err.code = data.error.code;
      err.reason = data.error.errors?.[0]?.reason;
      throw err;
    }
    return data;
  }

  // Runs step() forever. step returns how long to wait before the next run.
  function poll(platform, step, errorDelay) {
    const run = async () => {
      let wait;
      try {
        wait = await step();
      } catch (err) {
        onStatus(platform, 'error', err.message);
        wait = err.retryIn || errorDelay;
      }
      later(run, wait);
    };
    onStatus(platform, 'starting');
    run();
  }

  // ── YouTube (Data API, API key) ──
  function startYoutube() {
    const key = env.YOUTUBE_API_KEY;
    const channel = (env.YOUTUBE_CHANNEL || '').trim();
    const fixedChatId = env.YOUTUBE_LIVE_CHAT_ID || '';
    let chatId = fixedChatId;
    let pageToken = '';
    let uploads = '';
    let channelId = '';
    let lastSearch = 0;

    const yt = (path, params) => getJson(`${YOUTUBE_API}/${path}`, { ...params, key });

    async function chatIdOf(videoIds) {
      if (!videoIds.length) return '';
      const data = await yt('videos', { part: 'liveStreamingDetails', id: videoIds.join(',') });
      const live = (data.items || []).map(v => v.liveStreamingDetails)
        .find(d => d?.activeLiveChatId && d.actualStartTime && !d.actualEndTime);
      return live?.activeLiveChatId || '';
    }

    async function findChat() {
      if (!uploads) {
        const by = /^UC[\w-]{22}$/.test(channel) ? { id: channel } : { forHandle: channel };
        const data = await yt('channels', { part: 'contentDetails', ...by });
        channelId = data.items?.[0]?.id || '';
        uploads = data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads || '';
        if (!uploads) throw new Error(`Channel "${channel}" not found`);
      }
      const recent = await yt('playlistItems', { part: 'contentDetails', playlistId: uploads, maxResults: '10' })
        .catch((err) => { if (err.code === 404) return {}; throw err; }); // Channel without videos
      const found = await chatIdOf((recent.items || []).map(i => i.contentDetails.videoId));
      if (found) return found;

      // Search also finds streams missing from the list above, but YouTube only
      // allows 100 searches a day
      if (Date.now() - lastSearch < 15 * 60000) return '';
      lastSearch = Date.now();
      const search = await yt('search', { part: 'id', channelId, eventType: 'live', type: 'video', maxResults: '5' });
      return chatIdOf((search.items || []).map(i => i.id.videoId));
    }

    poll('youtube', async () => {
      try {
        if (!chatId) {
          if (!channel) {
            onStatus('youtube', 'error', 'Set YOUTUBE_CHANNEL to your handle or channel ID');
            return 10 * 60000;
          }
          chatId = await findChat();
          pageToken = '';
          if (!chatId) {
            onStatus('youtube', 'waiting', 'No live stream found');
            return 60000;
          }
        }
        const params = { liveChatId: chatId, part: 'snippet,authorDetails', maxResults: '200' };
        if (pageToken) params.pageToken = pageToken;
        const data = await yt('liveChat/messages', params);
        onStatus('youtube', 'connected');
        pageToken = data.nextPageToken || '';
        for (const item of data.items || []) {
          onMessage('youtube', item.authorDetails?.displayName || 'YouTube viewer', item.snippet?.displayMessage || '', {
            id: item.id,
            sentAt: item.snippet?.publishedAt,
          });
        }
        if (data.offlineAt) chatId = fixedChatId;
        // Each read costs 5 of the 10,000 daily units
        return Math.max(data.pollingIntervalMillis || 0, 10000);
      } catch (err) {
        if (['liveChatEnded', 'liveChatNotFound', 'liveChatDisabled'].includes(err.reason)) {
          chatId = fixedChatId;
          pageToken = '';
          onStatus('youtube', 'waiting', err.reason === 'liveChatDisabled' ? 'Live chat is turned off for this stream' : 'The last live chat has ended');
          return 60000;
        }
        if (err.reason === 'quotaExceeded' || err.reason === 'dailyLimitExceeded') err.retryIn = 15 * 60000;
        throw err;
      }
    }, 30000);
  }

  // ── Kick (the website's own chat connection, no login) ──
  function startKick() {
    const chatroom = env.KICK_CHANNEL_ID;
    const safe = (value) => typeof value === 'string' && /^[\w-]+$/.test(value);

    async function getConnection() {
      try {
        const { data } = await getJson(KICK_CONNECTION_API, null, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client: { id: crypto.randomUUID(), type: 'web' },
            capabilities: { accepted_providers: [{ provider: 'pusher' }] },
          }),
        });
        const found = data?.connections?.find(c => c.provider === 'pusher')?.credentials;
        if (safe(found?.app_key) && safe(found?.cluster)) return found;
      } catch {}
      return KICK_FALLBACK;
    }

    async function connect() {
      const { app_key: appKey, cluster } = await getConnection();
      if (stopped) return;
      const ws = new Socket(`wss://ws-${cluster}.pusher.com/app/${appKey}?protocol=7&client=js&version=7.6.0&flash=false`);
      sockets.add(ws);
      let problem = '';

      ws.on('open', () => ws.send(JSON.stringify({
        event: 'pusher:subscribe',
        data: { channel: `chatrooms.${chatroom}.v2` },
      })));

      ws.on('message', (raw) => {
        try {
          const { event, data } = JSON.parse(raw);
          const payload = typeof data === 'string' ? JSON.parse(data) : data;
          if (event === 'pusher:ping') {
            ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
          } else if (event === 'pusher_internal:subscription_succeeded') {
            onStatus('kick', 'connected');
          } else if (event === 'pusher:error' || event === 'pusher:subscription_error') {
            problem = payload?.message || 'Kick refused the chat connection';
            ws.close();
          } else if (event === 'App\\Events\\ChatMessageEvent') {
            // Emotes arrive as [emote:12345:name]
            const text = String(payload.content || '').replace(/\[emote:\d+:([^\]]*)\]/g, '$1');
            onMessage('kick', payload.sender?.username || 'Kick viewer', text, {
              id: payload.id,
              sentAt: payload.created_at,
            });
          }
        } catch {}
      });

      ws.on('error', (err) => { problem = err.message; });
      ws.on('close', () => {
        sockets.delete(ws);
        if (stopped) return;
        if (problem) onStatus('kick', 'error', problem);
        else onStatus('kick', 'reconnecting');
        later(connect, problem ? 30000 : 5000);
      });
    }

    onStatus('kick', 'starting');
    connect();
  }

  // ── Facebook and Instagram (Graph API) ──
  // Both are read newest first, so each read starts with the latest comments
  function startMeta(platform, { fixedId, findLive, read, toMessage, interval, waiting }) {
    let liveId = fixedId;
    let checkedAt = Date.now();

    poll(platform, async () => {
      // A new stream has a new ID, so look for it again every minute
      if (!fixedId && (!liveId || Date.now() - checkedAt > 60000)) {
        liveId = await findLive();
        checkedAt = Date.now();
      }
      if (!liveId) {
        onStatus(platform, 'waiting', waiting);
        return 20000;
      }
      let data;
      try {
        data = await read(liveId);
      } catch (err) {
        if (err.code === 100) liveId = fixedId;
        throw err;
      }
      onStatus(platform, 'connected');
      const messages = (data.data || []).map(toMessage);
      messages.sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt));
      for (const m of messages) onMessage(platform, m.username, m.text, { id: m.id, sentAt: m.sentAt });
      return interval;
    }, 20000);
  }

  function startFacebook() {
    const token = env.FACEBOOK_PAGE_ACCESS_TOKEN;
    startMeta('facebook', {
      fixedId: env.FACEBOOK_LIVE_VIDEO_ID || '',
      waiting: 'No live video found',
      interval: 8000,
      findLive: async () => {
        const data = await getJson(`${GRAPH_API}/me/live_videos`, { fields: 'id,status', access_token: token });
        return data.data?.find(v => v.status === 'LIVE')?.id || '';
      },
      read: (id) => getJson(`${GRAPH_API}/${id}/comments`, {
        fields: 'id,message,created_time,from',
        filter: 'stream',
        live_filter: 'no_filter',
        order: 'reverse_chronological',
        limit: '100',
        access_token: token,
      }),
      // Facebook leaves out the name when the token isn't allowed to see it
      toMessage: (c) => ({ id: c.id, username: c.from?.name || 'Facebook viewer', text: c.message, sentAt: c.created_time }),
    });
  }

  function startInstagram() {
    const token = env.INSTAGRAM_PAGE_ACCESS_TOKEN;
    let accountId = '';
    startMeta('instagram', {
      fixedId: env.INSTAGRAM_LIVE_MEDIA_ID || '',
      waiting: 'No live video found',
      interval: 10000,
      findLive: async () => {
        if (!accountId) {
          const me = await getJson(`${GRAPH_API}/me`, { fields: 'instagram_business_account', access_token: token });
          accountId = me.instagram_business_account?.id || '';
          if (!accountId) throw new Error('This Facebook Page has no Instagram professional account linked');
        }
        const data = await getJson(`${GRAPH_API}/${accountId}/live_media`, { access_token: token });
        return data.data?.[0]?.id || '';
      },
      read: (id) => getJson(`${GRAPH_API}/${id}/comments`, { fields: 'id,text,username,timestamp', limit: '50', access_token: token }),
      toMessage: (c) => ({ id: c.id, username: c.username || 'Instagram viewer', text: c.text, sentAt: c.timestamp }),
    });
  }

  const start = (platform, needed, run) => {
    if (env[`${platform.toUpperCase()}_ENABLED`] !== 'true') return;
    if (!env[needed]) onStatus(platform, 'error', `${needed} is not set`);
    else run();
  };
  start('youtube', 'YOUTUBE_API_KEY', startYoutube);
  start('kick', 'KICK_CHANNEL_ID', startKick);
  start('facebook', 'FACEBOOK_PAGE_ACCESS_TOKEN', startFacebook);
  start('instagram', 'INSTAGRAM_PAGE_ACCESS_TOKEN', startInstagram);

  return {
    stop() {
      stopped = true;
      timers.forEach(clearTimeout);
      sockets.forEach(ws => ws.close());
    },
  };
}

module.exports = { createFeed, startChatReaders };
