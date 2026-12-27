// Sends one running stream to one platform. ffmpeg copies the video without
// re-encoding, so it uses little CPU. If the platform drops or refuses the
// stream, only this copy is retried.

const { spawn } = require('child_process');

const RETRY_SECONDS = [2, 5, 10, 20, 30];
const LIVE_AFTER_MS = 4_000;     // Video has been accepted for this long, so it counts as live
const STEADY_AFTER_MS = 30_000;  // Live this long, so the next problem starts from a quick retry
const STUCK_AFTER_MS = 20_000;   // Nothing has been accepted for this long
const CA_FILE = process.env.CA_FILE || '/etc/ssl/certs/ca-certificates.crt';

function ffmpegArgs(source, url, key) {
  const { protocol, pathname } = new URL(url);
  const timeout = ['-rw_timeout', '15000000'];
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'warning', '-progress', 'pipe:1', '-stats_period', '1',
    ...timeout, '-i', source,
    '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-flvflags', 'no_duration_filesize',
    ...timeout, ...(protocol === 'rtmps:' ? ['-tls_verify', '1', '-ca_file', CA_FILE] : []),
    '-rtmp_app', pathname.slice(1), '-rtmp_playpath', key, '-rtmp_tcurl', url,
    '-f', 'flv', url,
  ];
}

/** What went wrong, in words that never include ffmpeg's own output. */
function explain(output, wasLive) {
  if (/certificate|SSL|\btls\b/i.test(output)) return 'A secure connection could not be made. Check the server address.';
  if (/resolve hostname|Name does not resolve/i.test(output)) return 'The server address can\'t be found. Check it for typos.';
  if (/Connection refused|timed out|unreachable/i.test(output)) return 'The platform is not answering.';
  if (wasLive) return 'The platform ended the connection.';
  return 'The platform refused the stream. The key is usually wrong or expired.';
}

class Push {
  constructor({ source, url, key, onLive = () => {} }) {
    Object.assign(this, { source, url, key, onLive, state: 'connecting', message: '', kbps: 0, failures: 0, liveSince: null, stopped: false });
    this.start();
  }

  start() {
    const child = spawn('ffmpeg', ffmpegArgs(this.source, this.url, this.key), { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let bytes = 0;
    let firstAt = 0;
    let movedAt = Date.now();
    let stuck = false;
    this.child = child;
    child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
    child.stdout.on('data', (chunk) => {
      const total = Number([...String(chunk).matchAll(/^total_size=(\d+)$/gm)].pop()?.[1] || 0);
      if (total <= bytes) return;
      const now = Date.now();
      if (firstAt) {
        // Averaged over about ten readings, because each one alone jumps around
        const reading = ((total - bytes) * 8) / Math.max(now - movedAt, 1);
        this.kbps = Math.round(this.kbps ? this.kbps * 0.9 + reading * 0.1 : reading);
      }
      firstAt ||= now;
      bytes = total;
      movedAt = now;
      if (this.state !== 'live' && now - firstAt >= LIVE_AFTER_MS) {
        Object.assign(this, { state: 'live', message: '', liveSince: now });
        this.onLive();
      }
      if (this.liveSince && now - this.liveSince > STEADY_AFTER_MS) this.failures = 0;
    });
    const watch = setInterval(() => {
      if (Date.now() - movedAt < STUCK_AFTER_MS) return;
      stuck = true;
      child.kill('SIGKILL');
    }, 1000);
    let done = false;
    const ended = () => {
      if (done) return;
      done = true;
      clearInterval(watch);
      if (this.stopped) return;
      const message = stuck ? 'The platform stopped taking video.' : explain(output, !!this.liveSince);
      const wait = RETRY_SECONDS[Math.min(this.failures, RETRY_SECONDS.length - 1)];
      Object.assign(this, { state: 'retrying', message, kbps: 0, liveSince: null, failures: this.failures + 1 });
      this.timer = setTimeout(() => this.start(), wait * 1000);
    };
    child.on('error', ended);
    child.on('close', ended);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    const { child } = this;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 3000).unref();
  }

  status() {
    return { state: this.state, message: this.message, kbps: this.kbps, liveSince: this.liveSince };
  }
}

module.exports = { Push, ffmpegArgs, explain };
