const test = require('node:test');
const assert = require('node:assert');
const { checkUrl, checkKey, PLATFORMS } = require('../platforms');
const { ffmpegArgs, explain } = require('../push');

const lookup = async (host) => {
  if (host === 'missing.example') throw new Error('ENOTFOUND');
  if (host === 'mixed.example') return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
  return [{ address: { 'inside.example': '172.18.0.3', '::1': '::1', 'mapped.example': '::ffff:127.0.0.1' }[host] || '93.184.216.34', family: ['::1', 'mapped.example'].includes(host) ? 6 : 4 }];
};

test('server addresses', async () => {
  assert.equal(await checkUrl(' rtmps://live.example:443/rtmp/ ', { lookup }), 'rtmps://live.example:443/rtmp');
  for (const { url } of Object.values(PLATFORMS)) if (url) assert.equal(await checkUrl(url, { lookup }), url);
  for (const bad of ['', 'live.example/app', 'http://live.example/app', 'file:///etc/passwd', 'rtmp://live.example', 'rtmp://live.example/app?key=1', 'rtmp://user:pw@live.example/app']) {
    await assert.rejects(checkUrl(bad, { lookup }), /server address/, bad);
  }
  await assert.rejects(checkUrl('rtmp://missing.example/app', { lookup }), /can't be found/);
  for (const host of ['inside.example', 'mixed.example', '[::1]', 'mapped.example']) await assert.rejects(checkUrl(`rtmp://${host}/app`, { lookup }), /own network/, host);
});

test('keys', () => {
  assert.equal(checkKey(' FB-1-0-Ab?s_bl=1&s_sw=0 \n'), 'FB-1-0-Ab?s_bl=1&s_sw=0');
  for (const bad of ['', 'abc', 'two words', 'line\nbreak', 'rtmp://live.example/app/key']) assert.throws(() => checkKey(bad), /stream key/);
});

test('ffmpeg gets the key as one value, and checks certificates', () => {
  const args = ffmpegArgs('rtmp://relay/live/a', 'rtmps://live.example:443/rtmp', 'k/e:y?a=1');
  assert.equal(args[args.indexOf('-rtmp_playpath') + 1], 'k/e:y?a=1');
  assert.equal(args[args.indexOf('-rtmp_app') + 1], 'rtmp');
  assert.equal(args[args.indexOf('-tls_verify') + 1], '1');
  assert.ok(!ffmpegArgs('a', 'rtmp://live.example/app', 'key1').includes('-tls_verify'));
});

test('messages never repeat ffmpeg output', () => {
  for (const output of ['Error opening rtmp://x/app/SECRET', 'certificate SECRET', 'Connection refused SECRET', '']) {
    assert.ok(!explain(output, false).includes('SECRET'));
  }
});
