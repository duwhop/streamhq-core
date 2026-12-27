// ═══════════════════════════════════════════════════════════
// DESTINATIONS
// ═══════════════════════════════════════════════════════════
// The bridge's side of the platforms and stream keys page. The keys live in
// the stream sender (see stream-sender/sender.js). This passes signed-in
// requests on to it and tells the rest of the bridge what it is sending.
// ═══════════════════════════════════════════════════════════

const PREFIX = '/dashboard/destinations';

function createDestinations(env, names) {
  const senderUrl = env.SENDER_URL || 'http://stream-sender:9092';
  const relayUrl = 'rtmp://rtmp-relay/live';
  let latest = null; // The sender's last answer

  async function refresh() {
    try {
      const response = await fetch(`${senderUrl}/state`, { signal: AbortSignal.timeout(3000) });
      latest = response.ok ? await response.json() : null;
    } catch { latest = null; }
  }

  const nameOf = (id) => names.list().find((entry) => entry.id === id)?.name;

  /** What is live, for names.tick(). Streams the sender doesn't know keep the relay's own answer. */
  function publishers(fromRelay) {
    const live = (latest?.live || []).filter(({ id }) => nameOf(id));
    if (!live.length) return fromRelay;
    return [...live.map(({ id, forMs }) => ({ app: nameOf(id), forMs })), ...fromRelay.filter(({ app }) => app !== 'live')];
  }

  /** One entry for each platform that is switched on for a running stream. */
  function sending() {
    return (latest?.live || []).flatMap(({ id }) => Object.entries(latest.accounts[id]?.platforms || {})
      .filter(([, target]) => target.on)
      .map(([platform, target]) => ({
        address: `${latest.platforms[platform].label} (${nameOf(id) || 'removed name'})`,
        bwVideo: target.kbps * 1000,
        connectionTime: target.liveSince ? Date.now() - target.liveSince : 0,
        connected: target.state === 'live',
        message: target.message,
      })));
  }

  /** The address to record from: the active name's stream if it is live, or else any that is. */
  function recordFrom() {
    if (env.RTMP_SOURCE) return env.RTMP_SOURCE;
    const live = latest?.live || [];
    const active = names.active().entry.id;
    const stream = live.find(({ id }) => id === active) || live[0];
    return `${relayUrl}/${stream ? stream.id : 'stream'}`;
  }

  /** The address to play recordings and the browser studio to. */
  const publishTo = () => env.RTMP_SOURCE || `${relayUrl}/${names.active().entry.id}`;

  async function forward(req, res, route) {
    const send = (code, text) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(text);
    };
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 10_000) return send(413, JSON.stringify({ error: 'That is too long.' }));
    }
    try {
      const response = await fetch(senderUrl + route, {
        method: req.method,
        body: body || undefined,
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      if (route !== '/state' || !response.ok) return send(response.status, text);
      return send(200, JSON.stringify({ ...JSON.parse(text), obsServer: env.OBS_SERVER || '' }));
    } catch {
      return send(502, JSON.stringify({ error: 'The stream sender is not running.' }));
    }
  }

  // Answers the /dashboard/destinations routes. Returns true if it handled the request.
  function handleRoute(req, res) {
    const route = req.url.split('?')[0];
    if (route !== PREFIX && !route.startsWith(`${PREFIX}/accounts/`)) return false;
    forward(req, res, route === PREFIX ? '/state' : route.slice(PREFIX.length))
      .catch(() => res.destroy());
    return true;
  }

  return { refresh, publishers, sending, recordFrom, publishTo, handleRoute };
}

module.exports = { createDestinations };
