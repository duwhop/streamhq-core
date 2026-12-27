// ═══════════════════════════════════════════════════════════
// ACCESS CONTROL
// ═══════════════════════════════════════════════════════════
// One shared access token (ACCESS_TOKEN) unlocks every control.
// Signing in sets a signed, HttpOnly cookie that lasts 30 days.
// Changing ACCESS_TOKEN signs every device out.
//
// If ACCESS_TOKEN is missing or weak, controls stay locked.
// ═══════════════════════════════════════════════════════════

const crypto = require('crypto');

const COOKIE = 'streamhq_session';
const SESSION_SECONDS = 30 * 86400;
const MIN_TOKEN_LENGTH = 24;

const TOKEN = (process.env.ACCESS_TOKEN || '').trim();
const DISABLED = process.env.AUTH_DISABLED === 'true';
const CONFIGURED = TOKEN.length >= MIN_TOKEN_LENGTH;

if (DISABLED) {
  console.warn('[Access] ⚠️  AUTH_DISABLED=true — anyone who can reach this server can control it. Local development only.');
} else if (!CONFIGURED) {
  console.error(`[Access] ACCESS_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters. All controls are LOCKED. Generate one with: openssl rand -hex 24`);
}

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
const sign = (expires) => crypto.createHmac('sha256', TOKEN).update(`session:${expires}`).digest('hex');

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === COOKIE) return part.slice(eq + 1).trim();
  }
  return '';
}

function isAuthed(req) {
  if (DISABLED) return true;
  if (!CONFIGURED) return false;

  // Scripts and stream decks can send the token as a header
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ') && safeEqual(header.slice(7).trim(), TOKEN)) return true;

  const [expires, signature] = readCookie(req).split('.');
  if (!/^\d+$/.test(expires || '') || !signature) return false;
  return Number(expires) > Date.now() && safeEqual(signature, sign(expires));
}

function setCookie(req, res, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

function sendJson(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function handleLogin(req, res) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 2048) req.destroy();
  });
  req.on('end', () => {
    let token = '';
    try { token = JSON.parse(body).token; } catch {}
    if (!CONFIGURED) return sendJson(res, 503, { error: 'ACCESS_TOKEN is not set on the server' });
    if (typeof token !== 'string' || !safeEqual(token.trim(), TOKEN)) {
      return sendJson(res, 401, { error: 'Wrong access token' });
    }
    const expires = Date.now() + SESSION_SECONDS * 1000;
    setCookie(req, res, `${expires}.${sign(expires)}`, SESSION_SECONDS);
    sendJson(res, 200, { ok: true });
  });
}

// Loaded by the control pages: sends signed-out visitors to the login page.
// OBS and viewer displays stay open, because they are read-only.
const GUARD_JS = `(function () {
  var p = new URLSearchParams(location.search);
  if (p.get('obs') === '1' || p.get('viewer') === '1') return;
  fetch('/auth/session', { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (s) {
      if (!s.authed) location.replace('/auth/login?next=' + encodeURIComponent(location.pathname + location.search));
    })
    .catch(function () {});
})();
`;

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Stream HQ — Sign in</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #07070c; color: #e2e8f0; font-family: ui-monospace, Menlo, monospace; }
  form { width: min(320px, 90vw); display: flex; flex-direction: column; gap: 14px; }
  h1 { font-size: 15px; letter-spacing: .12em; color: #00f0ff; }
  label { font-size: 13px; color: #94a3b8; }
  input, button { width: 100%; padding: 12px; border-radius: 8px; font: inherit; font-size: 16px; }
  input { background: #0a0a10; border: 1px solid #334155; color: inherit; }
  button { background: #00f0ff1a; border: 1px solid #00f0ff80; color: #00f0ff; cursor: pointer; }
  p { min-height: 1.4em; font-size: 13px; color: #f87171; }
</style>
</head>
<body>
<form>
  <h1>STREAM HQ</h1>
  <label for="token">Access token</label>
  <input id="token" type="password" autocomplete="current-password" autofocus required>
  <button>Sign in</button>
  <p role="alert"></p>
</form>
<script>
  document.querySelector('form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var msg = document.querySelector('p');
    msg.textContent = '';
    try {
      var r = await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: document.getElementById('token').value }) });
      if (!r.ok) { msg.textContent = (await r.json()).error; return; }
      var next = new URL(new URLSearchParams(location.search).get('next') || '/dashboard.html', location.origin);
      location.replace(next.origin === location.origin ? next.href : '/dashboard.html');
    } catch (err) { msg.textContent = 'Could not reach the server. Try again.'; }
  });
</script>
</body>
</html>
`;

// Answers the sign-in routes. Returns true if it handled the request.
function handleRoute(req, res) {
  const route = `${req.method} ${req.url.split('?')[0]}`;
  if (route === 'GET /auth/session') sendJson(res, 200, { authed: isAuthed(req) });
  else if (route === 'POST /auth/login') handleLogin(req, res);
  else if (route === 'POST /auth/logout') { setCookie(req, res, '', 0); sendJson(res, 200, { ok: true }); }
  else if (route === 'GET /auth/login') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' }); res.end(LOGIN_HTML); }
  else if (route === 'GET /auth/guard.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache' }); res.end(GUARD_JS); }
  else return false;
  return true;
}

module.exports = { isAuthed, handleRoute };
