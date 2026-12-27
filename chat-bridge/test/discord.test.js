const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDiscord, configFromEnv, buildMessage } = require('../discord');
const { createStreamerNames } = require('../streamer-names');

const WEBHOOK = 'https://discord.com/api/webhooks/123/secret-token';
const MINUTE = 60_000;
let clock;
let env;

beforeEach(() => {
  clock = 1_800_000_000_000;
  env = {
    DISCORD_WEBHOOK_URL: WEBHOOK,
    TWITCH_ENABLED: 'true',
    TWITCH_CHANNEL: 'some_streamer',
    ANALYTICS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'discord-')),
  };
});

const answer = (status, body = {}) => ({ ok: status < 300, status, headers: new Headers(), json: async () => body });

/** A pretend stream, Discord and clock. `replies` are Discord's answers in order, then 200s. */
function setup({ replies = [], events = [], twitch } = {}) {
  const posts = [];
  const fetchImpl = async (url, options) => {
    if (url.startsWith('https://discord.com/')) {
      posts.push({ url, body: JSON.parse(options.body) });
      const reply = replies.shift() ?? answer(200);
      if (reply instanceof Error) throw reply;
      return reply;
    }
    assert.ok(twitch, `unexpected request to ${new URL(url).hostname}`);
    return twitch(url, options);
  };
  let names;
  let discord;
  const start = () => {
    names = createStreamerNames(env, { now: () => clock });
    discord = createDiscord(env, names, { fetchImpl, now: () => clock, getEvents: () => events });
  };
  start();
  let startedAt = null;
  return {
    posts,
    get discord() { return discord; },
    get names() { return names; },
    restart: start,
    async run(live, ms, app = 'live') {
      if (!live) startedAt = null;
      else startedAt ??= clock;
      for (const end = clock + ms; clock < end;) {
        clock += 10_000;
        names.tick(live ? [{ app, forMs: clock - startedAt }] : []);
        await discord.tick({ checkedAt: clock });
      }
    },
  };
}

test('announces a stream once, with the typed title and category', async () => {
  const s = setup();
  s.discord.setInfo({ title: 'Building a robot', category: 'Science' });
  await s.run(true, 60 * MINUTE);
  assert.equal(s.posts.length, 1);
  const { url, body } = s.posts[0];
  assert.equal(new URL(url).searchParams.get('wait'), 'true');
  assert.equal(body.content, '🔴 **some\\_streamer** is live!');
  assert.equal(body.embeds[0].title, 'Building a robot');
  assert.equal(body.embeds[0].description, 'Streaming **Science**');
  assert.match(body.embeds[0].fields[0].value, /\[Twitch\]\(https:\/\/www\.twitch\.tv\/some_streamer\)/);
  assert.deepEqual(body.allowed_mentions, { parse: [] });
});

test('announces each name with its own channels, also when switching between them', async () => {
  const s = setup();
  s.names.setList([
    { name: 'First Name', relayName: 'one', twitch: 'first', youtube: '@first' },
    { name: 'Second Name', relayName: 'two', twitch: 'second', kick: 'second' },
  ]);
  s.discord.setInfo({ title: 'Morning show', guests: 'Nova' });
  await s.run(true, 5 * MINUTE, 'one');
  await s.run(false, 10_000);
  await s.run(true, 5 * MINUTE, 'two');
  assert.equal(s.posts.length, 2);
  const [first, second] = s.posts.map((p) => p.body);
  assert.equal(first.content, '🔴 **First Name** ft **Nova** is live!');
  assert.equal(first.embeds[0].fields[0].value, '[Twitch](https://www.twitch.tv/first) · [YouTube](https://www.youtube.com/@first/live)');
  assert.equal(second.content, '🔴 **Second Name** is live!');
  assert.equal(second.embeds[0].title, undefined);
  assert.equal(second.embeds[0].fields[0].value, '[Twitch](https://www.twitch.tv/second) · [Kick](https://kick.com/second)');
});

test('uses the name picked by hand', async () => {
  const s = setup();
  s.names.setList([{ id: 'a', name: 'First' }, { id: 'b', name: 'Second' }]);
  s.names.pick('b');
  await s.run(true, MINUTE, 'first');
  assert.equal(s.posts[0].body.content, '🔴 **Second** is live!');
});

test('adds the players typed for this stream, and leaves "ft" out without any', async () => {
  const s = setup();
  s.names.setList([{ name: 'Ket' }]);
  s.discord.setInfo({ guests: ' @ace_gamer, Nova,, Nova ' });
  assert.equal(s.discord.status().guests, 'ace_gamer, Nova');
  await s.run(true, 5 * MINUTE);
  await s.run(false, MINUTE);
  s.discord.setInfo({ title: 'Next one' }); // Changing the title doesn't bring the players along
  await s.run(false, 20 * MINUTE);
  assert.equal(s.discord.status().guests, '');
  await s.run(true, 5 * MINUTE);
  assert.deepEqual(s.posts.map((p) => p.body.content), [
    '🔴 **Ket** ft **ace\\_gamer**, **Nova** is live!',
    '🔴 **Ket** is live!',
  ]);
  assert.equal(s.posts[1].body.embeds[0].title, 'Next one');
});

test('forgets the players when the bridge was down between two streams', async () => {
  const s = setup();
  s.discord.setInfo({ guests: 'Nova' });
  await s.run(true, 5 * MINUTE);
  clock += 60 * MINUTE;
  s.restart();
  await s.run(false, 10_000);
  await s.run(true, 5 * MINUTE);
  assert.match(s.posts[0].body.content, /Nova/);
  assert.doesNotMatch(s.posts[1].body.content, /ft|Nova/);
});

test('typed names cannot ping anyone, even when pings are on', async () => {
  env.DISCORD_MENTION = 'here';
  const s = setup();
  s.names.setList([{ name: '@everyone' }]);
  s.discord.setInfo({ guests: '@everyone, x @here, <@&123>, <@456>' });
  await s.run(true, MINUTE);
  const { content } = s.posts[0].body;
  assert.equal(content.match(/@(?:everyone|here|&?\d)/g).join(), '@here', 'only the ping from the settings');
  assert.ok(content.startsWith('@here '));
});

test('ignores a connection that only lasts a moment', async () => {
  const s = setup();
  await s.run(true, 10_000);
  await s.run(false, MINUTE);
  assert.equal(s.posts.length, 0);
});

test('does not announce again after a dropped connection, but does for the next stream', async () => {
  const s = setup();
  s.discord.setInfo({ title: 'First' });
  await s.run(true, 5 * MINUTE);
  await s.run(false, 8 * MINUTE);
  await s.run(true, 5 * MINUTE);
  assert.equal(s.posts.length, 1);
  await s.run(false, 11 * MINUTE);
  await s.run(true, 5 * MINUTE);
  assert.equal(s.posts.length, 2);
  assert.equal(s.posts[1].body.embeds[0].title, undefined, 'the old title is not reused');
});

test('keeps a title typed soon after the previous stream ended', async () => {
  const s = setup();
  await s.run(true, 5 * MINUTE);
  await s.run(false, 2 * MINUTE);
  s.discord.setInfo({ title: 'Second' });
  await s.run(false, 20 * MINUTE);
  await s.run(true, 5 * MINUTE);
  assert.equal(s.posts[1].body.embeds[0].title, 'Second');
});

test('restarting the bridge mid-stream does not announce again', async () => {
  const s = setup();
  await s.run(true, 5 * MINUTE);
  clock += 30 * MINUTE; // The bridge was down, the stream was not
  s.restart();
  await s.run(true, 5 * MINUTE);
  assert.equal(s.posts.length, 1);
});

test('an unreachable relay is not treated as the end of the stream', async () => {
  const s = setup();
  await s.run(true, 5 * MINUTE);
  const stale = { checkedAt: clock };
  for (let i = 0; i < 90; i++) { clock += 10_000; await s.discord.tick(stale); }
  assert.equal(s.posts.length, 1);
  assert.equal(s.discord.status().announced, true);
});

test('uses the scheduled title when none was typed', async () => {
  const s = setup({ events: [
    { title: 'Cancelled', startTime: clock, status: 'cancelled' },
    { title: 'Tomorrow', startTime: clock + 1440 * MINUTE, status: 'scheduled' },
    { title: 'Weekly build', startTime: clock + 10 * MINUTE, status: 'scheduled' },
  ] });
  await s.run(true, MINUTE);
  assert.equal(s.posts[0].body.embeds[0].title, 'Weekly build');
});

test('falls back to the Twitch title and category', async () => {
  for (const auth of [{ TWITCH_CLIENT_ID: 'app', TWITCH_CLIENT_SECRET: 'shh' }, { TWITCH_OAUTH_TOKEN: 'oauth:bot' }]) {
    env = { ...env, ANALYTICS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'discord-')), ...auth };
    const s = setup({ twitch: async (url, { headers = {} }) => {
      if (url.endsWith('/oauth2/token')) return answer(200, { access_token: 'app-token' });
      if (url.endsWith('/oauth2/validate')) { assert.equal(headers.Authorization, 'OAuth bot'); return answer(200, { client_id: 'app' }); }
      assert.equal(headers['Client-Id'], 'app');
      if (url.includes('/helix/users?login=some_streamer')) return answer(200, { data: [{ id: '77' }] });
      if (url.endsWith('/helix/channels?broadcaster_id=77')) return answer(200, { data: [{ title: 'From Twitch', game_name: 'Chess' }] });
      return answer(404);
    } });
    await s.run(true, MINUTE);
    assert.equal(s.posts[0].body.embeds[0].title, 'From Twitch');
    assert.equal(s.posts[0].body.embeds[0].description, 'Streaming **Chess**');
    env = { ...env, TWITCH_CLIENT_ID: '', TWITCH_CLIENT_SECRET: '' };
  }
});

test('still announces when Twitch is down', async () => {
  env.TWITCH_OAUTH_TOKEN = 'bot';
  const s = setup({ twitch: async () => answer(500) });
  await s.run(true, MINUTE);
  assert.equal(s.posts.length, 1);
});

test('tries again when Discord is busy or down, and then stops', async () => {
  const s = setup({ replies: [answer(429, { retry_after: 45 }), answer(503), new TypeError('fetch failed')] });
  await s.run(true, 30_000);
  assert.equal(s.posts.length, 1);
  await s.run(true, 30_000);
  assert.equal(s.posts.length, 1, 'waits as long as Discord asked');
  await s.run(true, 20 * MINUTE);
  assert.equal(s.posts.length, 4);
  assert.equal(s.discord.status().lastResult.ok, true);

  env.ANALYTICS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-'));
  const down = setup({ replies: Array.from({ length: 20 }, () => answer(500)) });
  await down.run(true, 120 * MINUTE);
  assert.equal(down.posts.length, 5);
});

test('does not post twice after a timeout, and stops using a deleted webhook', async () => {
  const slow = setup({ replies: [Object.assign(new Error('late'), { name: 'TimeoutError' })] });
  await slow.run(true, 30 * MINUTE);
  assert.equal(slow.posts.length, 1);

  env.ANALYTICS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-'));
  const gone = setup({ replies: [answer(404)] });
  await gone.run(true, 5 * MINUTE);
  await gone.run(false, 15 * MINUTE);
  await gone.run(true, 5 * MINUTE);
  assert.equal(gone.posts.length, 1);
});

test('does nothing without a webhook', async () => {
  env.DISCORD_WEBHOOK_URL = '';
  const s = setup();
  await s.run(true, 5 * MINUTE);
  assert.equal(s.posts.length, 0);
  assert.equal(s.discord.status().configured, false);
});

test('checks the settings and never shows the webhook address', () => {
  for (const bad of ['http://discord.com/api/webhooks/1/a', 'https://discord.com.evil.example/api/webhooks/1/a', 'https://example.com/api/webhooks/1/a', 'nonsense']) {
    const config = configFromEnv({ ...env, DISCORD_WEBHOOK_URL: bad });
    assert.equal(config.webhookUrl, null);
    assert.equal(config.problems.length, 1);
  }
  assert.ok(configFromEnv({ ...env, DISCORD_WEBHOOK_URL: `${WEBHOOK}?thread_id=9` }).webhookUrl.includes('thread_id=9'));
  assert.ok(!JSON.stringify(setup().discord.status()).includes('secret-token'));
});

test('only pings who was asked for', () => {
  const message = (mention) => buildMessage(configFromEnv({ ...env, DISCORD_MENTION: mention }), { streamer: { name: 'X', links: [] }, title: '@everyone hi' });
  assert.deepEqual(message('').allowed_mentions, { parse: [] });
  assert.deepEqual(message('42').allowed_mentions, { parse: [], roles: ['42'] });
  assert.match(message('42').content, /^<@&42> /);
  assert.deepEqual(message('here').allowed_mentions, { parse: ['everyone'] });
});
