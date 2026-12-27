// The platforms a stream can be sent to, and the checks on what is typed in for them

const dns = require('dns').promises;
const net = require('net');

const PLATFORMS = {
  youtube: {
    label: 'YouTube',
    url: 'rtmps://a.rtmps.youtube.com:443/live2',
    keyPage: 'https://studio.youtube.com',
    help: 'In YouTube Studio choose Create, then Go live, then Stream. The key keeps working for later streams. Turn on Auto-start there, or press Go live yourself each time.',
  },
  twitch: {
    label: 'Twitch',
    url: 'rtmp://live.twitch.tv/app',
    keyPage: 'https://dashboard.twitch.tv/settings/stream',
    help: 'Copy the Primary Stream Key from your Twitch settings. It keeps working until you reset it.',
  },
  facebook: {
    label: 'Facebook',
    url: 'rtmps://live-api-s.facebook.com:443/rtmp',
    keyPage: 'https://www.facebook.com/live/producer',
    help: 'The account must be at least 60 days old and the Page or professional profile needs 100 followers. In Live Producer choose Streaming software, and turn on the persistent stream key so it can be used again.',
  },
  instagram: {
    label: 'Instagram',
    url: 'rtmps://live-upload.instagram.com:443/rtmp',
    keyPage: 'https://www.instagram.com',
    newKeyEachStream: true,
    help: 'Needs a public professional account with 1,000 followers. On a computer choose Create, then Live video. Every stream gets a new key, and you press Go live on Instagram once the preview shows. Instagram is made for vertical video.',
  },
  kick: {
    label: 'Kick',
    url: 'rtmps://fa723fc1b171.global-contribute.live-video.net:443/app',
    keyPage: 'https://dashboard.kick.com/stream',
    help: 'Open Stream URL and Key in your Kick dashboard. Check that the server address there matches the one here.',
  },
  tiktok: {
    label: 'TikTok',
    url: '',
    keyPage: 'https://livecenter.tiktok.com/producer',
    newKeyEachStream: true,
    help: 'TikTok decides which accounts get a key: 18 or older, about 1,000 followers, and approved for streaming software. Copy both the server address and the key from LIVE Producer before every stream.',
  },
};

const blocked = new net.BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) {
  blocked.addSubnet(address, bits, 'ipv4');
}
for (const [address, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(address, bits, 'ipv6');
const isLocal = ({ address, family }) => blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');

/** A checked server address without a trailing slash. Throws an error that can be shown. */
async function checkUrl(value, { allowLocal = false, lookup = dns.lookup } = {}) {
  let url;
  try { url = new URL(String(value).trim()); } catch { throw new Error('The server address should look like rtmps://example.com/app.'); }
  if (!['rtmp:', 'rtmps:'].includes(url.protocol)) throw new Error('The server address should start with rtmp:// or rtmps://.');
  const app = url.pathname.replace(/^\/+|\/+$/g, '');
  if (!url.hostname || !/^[\w./-]+$/.test(app) || url.search || url.hash || url.username || url.password) {
    throw new Error('Use only the server address here, such as rtmps://example.com/app. The key goes in its own box.');
  }
  let addresses;
  try { addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true }); } catch { throw new Error(`${url.hostname} can't be found. Check the server address for typos.`); }
  if (!allowLocal && addresses.some(isLocal)) throw new Error('That address is on this server\'s own network, not a streaming platform.');
  return `${url.protocol}//${url.host}/${app}`;
}

function checkKey(value) {
  const key = String(value).trim();
  if (!/^[\x21-\x7e]{4,1000}$/.test(key) || /^rtmps?:/i.test(key)) {
    throw new Error('That does not look like a stream key. Copy only the key and try again.');
  }
  return key;
}

module.exports = { PLATFORMS, checkUrl, checkKey };
