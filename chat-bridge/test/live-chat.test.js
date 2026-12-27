const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createFeed, startChatReaders } = require('../live-chat');

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

// Runs the readers against stand-in platform answers, matched by URL
async function run(env, answer, Socket) {
  const messages = [];
  const statuses = {};
  const urls = [];
  const readers = startChatReaders(env, {
    onMessage: (platform, username, text, meta) => messages.push({ platform, username, text, ...meta }),
    onStatus: (platform, status, detail) => { statuses[platform] = { status, detail }; },
    fetch: async (url) => {
      urls.push(url);
      const body = answer(new URL(url));
      return { status: body.error ? 400 : 200, json: async () => body };
    },
    Socket,
  });
  await settle();
  return { messages, statuses, urls, readers };
}

test('feed keeps messages in the order they were sent and drops repeats', () => {
  let clock = 1000;
  const feed = createFeed({ now: () => clock });
  clock = 5000;
  feed.add({ platform: 'twitch', username: 'a', message: 'second', id: '1', sentAt: 4000 });
  feed.add({ platform: 'youtube', username: 'b', message: 'first', id: '1', sentAt: new Date(3000).toISOString() });
  assert.strictEqual(feed.add({ platform: 'youtube', username: 'b', message: 'first', id: '1', sentAt: 3000 }), null);
  assert.strictEqual(feed.add({ platform: 'youtube', username: 'b', message: '   ' }), null);
  assert.deepStrictEqual(feed.history().map(m => m.message), ['first', 'second']);
});

test('feed marks messages from before the start as old and never uses a future time', () => {
  let clock = 1000;
  const feed = createFeed({ now: () => clock });
  clock = 5000;
  assert.strictEqual(feed.add({ platform: 'kick', message: 'x', id: '1', sentAt: 500 }).old, true);
  const future = feed.add({ platform: 'kick', message: 'x', id: '2', sentAt: 9000 });
  assert.strictEqual(future.timestamp, 5000);
  assert.strictEqual(future.old, false);
  assert.strictEqual(feed.add({ platform: 'kick', message: 'x' }).timestamp, 5000);
});

test('feed keeps a limited number of messages', () => {
  const feed = createFeed({ size: 3 });
  for (let i = 0; i < 5; i++) feed.add({ platform: 'twitch', message: `m${i}` });
  assert.deepStrictEqual(feed.history().map(m => m.message), ['m2', 'm3', 'm4']);
});

const YOUTUBE = { YOUTUBE_ENABLED: 'true', YOUTUBE_API_KEY: 'key', YOUTUBE_CHANNEL: '@ket' };
const youtubeAnswers = (url) => {
  const path = url.pathname.replace('/youtube/v3/', '');
  if (path === 'channels') {
    assert.strictEqual(url.searchParams.get('forHandle'), '@ket');
    return { items: [{ id: 'UC1', contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] };
  }
  if (path === 'playlistItems') return { items: [{ contentDetails: { videoId: 'old' } }, { contentDetails: { videoId: 'live' } }] };
  if (path === 'videos') return { items: [
    { liveStreamingDetails: { actualStartTime: 'x', actualEndTime: 'y' } },
    { liveStreamingDetails: { actualStartTime: 'x', activeLiveChatId: 'chat-1' } },
  ] };
  if (path === 'liveChat/messages') {
    assert.strictEqual(url.searchParams.get('liveChatId'), 'chat-1');
    return { items: [{ id: 'y1', snippet: { displayMessage: 'hi', publishedAt: '2026-01-01T00:00:00Z' }, authorDetails: { displayName: 'Yui' } }] };
  }
  throw new Error(`Unexpected ${path}`);
};

test('YouTube finds the live chat from the channel', async () => {
  const { messages, statuses, readers } = await run(YOUTUBE, youtubeAnswers);
  readers.stop();
  assert.deepStrictEqual(messages, [{ platform: 'youtube', username: 'Yui', text: 'hi', id: 'y1', sentAt: '2026-01-01T00:00:00Z' }]);
  assert.strictEqual(statuses.youtube.status, 'connected');
});

test('YouTube searches when the uploads list has no live stream, then waits', async () => {
  const { statuses, urls, readers } = await run(YOUTUBE, (url) => {
    if (url.pathname.endsWith('/search')) return { items: [] };
    if (url.pathname.endsWith('/videos')) return { items: [] };
    return youtubeAnswers(url);
  });
  readers.stop();
  assert.strictEqual(statuses.youtube.status, 'waiting');
  assert.strictEqual(urls.filter(u => u.includes('/search')).length, 1);
});

test('YouTube says what is missing or wrong', async () => {
  const noChannel = await run({ ...YOUTUBE, YOUTUBE_CHANNEL: '' }, youtubeAnswers);
  noChannel.readers.stop();
  assert.match(noChannel.statuses.youtube.detail, /YOUTUBE_CHANNEL/);
  const badKey = await run(YOUTUBE, () => ({ error: { code: 400, message: 'API key not valid' } }));
  badKey.readers.stop();
  assert.deepStrictEqual(badKey.statuses.youtube, { status: 'error', detail: 'API key not valid' });
});

test('Facebook reads newest first and shows the sender when it is allowed to', async () => {
  const { messages, statuses, readers } = await run({ FACEBOOK_ENABLED: 'true', FACEBOOK_PAGE_ACCESS_TOKEN: 't' }, (url) => {
    if (url.pathname.endsWith('/me/live_videos')) return { data: [{ id: '1', status: 'VOD' }, { id: '2', status: 'LIVE' }] };
    assert.ok(url.pathname.endsWith('/2/comments'));
    return { data: [
      { id: 'b', message: 'later', created_time: '2026-01-01T00:00:09+0000' },
      { id: 'a', message: 'earlier', created_time: '2026-01-01T00:00:01+0000', from: { name: 'Fay' } },
    ] };
  });
  readers.stop();
  assert.deepStrictEqual(messages.map(m => [m.username, m.text]), [['Fay', 'earlier'], ['Facebook viewer', 'later']]);
  assert.strictEqual(statuses.facebook.status, 'connected');
});

test('Instagram asks for the username and reads the live video', async () => {
  const { messages, readers } = await run({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_PAGE_ACCESS_TOKEN: 't' }, (url) => {
    if (url.pathname.endsWith('/me')) return { instagram_business_account: { id: '9' } };
    if (url.pathname.endsWith('/9/live_media')) return { data: [{ id: '7' }] };
    assert.match(url.searchParams.get('fields'), /username/);
    return { data: [{ id: 'i1', text: 'hey', username: 'ines', timestamp: '2026-01-01T00:00:00+0000' }] };
  });
  readers.stop();
  assert.deepStrictEqual(messages.map(m => [m.platform, m.username, m.text]), [['instagram', 'ines', 'hey']]);
});

class FakeSocket extends EventEmitter {
  constructor(url) { super(); this.url = url; this.sent = []; FakeSocket.last = this; }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.emit('close'); }
  receive(event, data) { this.emit('message', JSON.stringify({ event, data: JSON.stringify(data) })); }
}
const KICK = { KICK_ENABLED: 'true', KICK_CHANNEL_ID: '42' };

test('Kick looks up the current connection, answers pings and reads emotes as words', async () => {
  const { messages, statuses, readers } = await run(KICK, () => (
    { data: { connections: [{ provider: 'pusher', credentials: { app_key: 'newkey', cluster: 'eu1' } }] } }
  ), FakeSocket);
  const ws = FakeSocket.last;
  assert.ok(ws.url.startsWith('wss://ws-eu1.pusher.com/app/newkey?'));
  ws.emit('open');
  assert.strictEqual(ws.sent[0].data.channel, 'chatrooms.42.v2');
  assert.strictEqual(statuses.kick.status, 'starting');
  ws.receive('pusher_internal:subscription_succeeded', {});
  assert.strictEqual(statuses.kick.status, 'connected');
  ws.receive('pusher:ping', {});
  assert.strictEqual(ws.sent[1].event, 'pusher:pong');
  ws.receive('App\\Events\\ChatMessageEvent', { id: 'k1', content: 'gg [emote:37226:KEKW]', created_at: '2026-01-01T00:00:00+00:00', sender: { username: 'Kai' } });
  readers.stop();
  assert.deepStrictEqual(messages, [{ platform: 'kick', username: 'Kai', text: 'gg KEKW', id: 'k1', sentAt: '2026-01-01T00:00:00+00:00' }]);
});

test('Kick reports a refused connection and ignores unsafe connection details', async () => {
  const { statuses, readers } = await run(KICK, () => (
    { data: { connections: [{ provider: 'pusher', credentials: { app_key: 'x', cluster: 'evil.example/' } }] } }
  ), FakeSocket);
  assert.ok(new URL(FakeSocket.last.url).hostname.endsWith('.pusher.com'));
  assert.ok(!FakeSocket.last.url.includes('evil'));
  FakeSocket.last.receive('pusher:error', { code: 4001, message: 'App key not in this cluster' });
  readers.stop();
  assert.deepStrictEqual(statuses.kick, { status: 'error', detail: 'App key not in this cluster' });
});

test('platforms that are off stay quiet, and one missing its key says so', async () => {
  const { statuses, urls } = await run({ FACEBOOK_ENABLED: 'true' }, () => ({}));
  assert.deepStrictEqual(Object.keys(statuses), ['facebook']);
  assert.match(statuses.facebook.detail, /FACEBOOK_PAGE_ACCESS_TOKEN/);
  assert.strictEqual(urls.length, 0);
});
