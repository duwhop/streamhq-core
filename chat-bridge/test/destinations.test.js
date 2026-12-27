const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createDestinations } = require('../destinations');

const list = [{ id: 'a1', name: 'Alpha' }, { id: 'b2', name: 'Beta' }];
const names = { list: () => list, active: () => ({ entry: list[1] }) };
const answer = {
  live: [{ id: 'a1', forMs: 5000 }],
  platforms: { twitch: { label: 'Twitch' }, kick: { label: 'Kick' } },
  accounts: { a1: { platforms: { twitch: { on: true, state: 'live', kbps: 6000, liveSince: Date.now() }, kick: { on: false, state: 'idle' } } } },
};

async function withSender(run) {
  const requests = [];
  const server = http.createServer((req, res) => { requests.push(`${req.method} ${req.url}`); res.end(JSON.stringify(answer)); });
  await new Promise((resolve) => { server.listen(0, resolve); });
  try { await run(`http://localhost:${server.address().port}`, requests); } finally { server.close(); }
}

test('tells the rest of the bridge which name is live and where it goes', () => withSender(async (SENDER_URL) => {
  const destinations = createDestinations({ SENDER_URL }, names);
  await destinations.refresh();
  assert.deepEqual(destinations.publishers([{ app: 'live', forMs: 1 }, { app: 'other', forMs: 2 }]), [{ app: 'Alpha', forMs: 5000 }, { app: 'other', forMs: 2 }]);
  assert.deepEqual(destinations.sending().map((d) => [d.address, d.connected, d.bwVideo]), [['Twitch (Alpha)', true, 6000000]]);
  assert.equal(destinations.recordFrom(), 'rtmp://rtmp-relay/live/a1');
  assert.equal(destinations.publishTo(), 'rtmp://rtmp-relay/live/b2');
}));

test('an older setup without the sender works as before', async () => {
  const destinations = createDestinations({ SENDER_URL: 'http://localhost:1' }, names);
  await destinations.refresh();
  const fromRelay = [{ app: 'live', forMs: 1 }];
  assert.equal(destinations.publishers(fromRelay), fromRelay);
  assert.deepEqual(destinations.sending(), []);
  assert.equal(destinations.recordFrom(), 'rtmp://rtmp-relay/live/stream');
});

test('passes on only its own routes', () => withSender(async (SENDER_URL, requests) => {
  const destinations = createDestinations({ SENDER_URL }, names);
  assert.equal(destinations.handleRoute({ url: '/dashboard/names' }, {}), false);
  assert.equal(destinations.handleRoute({ url: '/dashboard/destinations/hook?call=publish' }, {}), false);
  const bridge = http.createServer((req, res) => { if (!destinations.handleRoute(req, res)) { res.statusCode = 404; res.end(); } });
  await new Promise((resolve) => { bridge.listen(0, resolve); });
  const base = `http://localhost:${bridge.address().port}/dashboard/destinations`;
  assert.equal((await (await fetch(base)).json()).obsServer, '');
  assert.equal((await fetch(`${base}/accounts/a1/platforms/twitch`, { method: 'POST', body: '{"on":true}' })).status, 200);
  assert.equal((await fetch(`${base}/health`)).status, 404);
  assert.deepEqual(requests, ['GET /state', 'POST /accounts/a1/platforms/twitch']);
  bridge.close();
}));
