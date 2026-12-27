# Stream HQ Core

Self-hosted multi-platform streaming toolkit. Stream to Twitch, YouTube, Kick, Facebook, and Instagram simultaneously from a single OBS setup.

## Features

- **Multi-Platform Relay** — One RTMP ingest, fan out to 5+ platforms
- **Unified Chat** — Aggregate chat from all platforms into one feed
- **OBS Overlays** — Task list, pomodoro timer, now-playing, chat bubbles
- **Chat Commands** — Viewers manage tasks, check songs, trigger stretches from any platform
- **Analytics** — Session tracking, viewer counts, peak moments, chat breakdowns
- **Cloud Recording** — MP4 segments with 7-day auto-cleanup
- **Stream Scheduling** — Countdown overlays, recurring events, pre-recorded playback
- **Discord Announcements** — Posts in your Discord channel when you go live, with what you're streaming
- **Browser Studio** — Stream without OBS using just a browser (camera + screen compositing)
- **Guest Invites** — Bring guests on stream with a shareable link

## Architecture

```
OBS ──RTMP──► Relay ──push──► Twitch, YouTube, Kick, Facebook, Instagram
                │
                └──► Chat Bridge ──WS──► Overlay (in OBS)
                                   │
                                   └──► Dashboard (in browser)

┌──────────────────────────────────────────────────┐
│                  Docker Stack                     │
│                                                   │
│  rtmp-relay        Port 1935   RTMP ingest        │
│  chat-bridge       Port 9090   WebSocket          │
│                    Port 9091   REST API            │
│  overlay-server    Port 8888   HTML pages          │
└──────────────────────────────────────────────────┘
```

## Quick Start

### 1. Clone and configure

```bash
git clone https://github.com/duwhop/streamhq-core.git
cd streamhq-core
cp chat-bridge/.env.example chat-bridge/.env
cp relay/nginx.conf.example relay/nginx.conf
```

### 2. Edit `chat-bridge/.env` with your credentials

```env
TWITCH_ENABLED=true
TWITCH_CHANNEL=YourTwitchUsername
TWITCH_BOT_USERNAME=YourTwitchUsername
TWITCH_OAUTH=oauth:your_twitch_oauth_token

YOUTUBE_ENABLED=true
YOUTUBE_API_KEY=your_youtube_api_key
```

### 3. Set your access token

Put a long random password in `chat-bridge/.env` as `ACCESS_TOKEN`. You sign in with it to use the controls and the platforms page. `openssl rand -hex 24` makes a good one. Without it, the controls stay locked.

### 4. Start everything

```bash
docker compose up -d
```

### 5. Add your platforms and point OBS to your relay

Open `http://your-server:8888/platforms.html`, sign in and add the name you stream under. Then paste a stream key for each platform. The page also shows the server address and the private stream key to put in OBS under Settings, Stream (Service: Custom).

### 6. Add the overlay in OBS

Add a **Browser Source** with URL `http://your-server:8888/?obs=1` at 1920x1080.

That's it — you're live on every connected platform.

## Ports

| Port | Protocol | Service |
|------|----------|---------|
| 1935 | RTMP | Stream ingest (OBS connects here) |
| 8888 | HTTP | Overlay web server |
| 9090 | WebSocket | Real-time overlay updates |
| 9091 | HTTP | REST API |

## Pages

| URL | Description |
|-----|-------------|
| `:8888/?obs=1` | Main overlay (timer, tasks, chat, now-playing) |
| `:8888/platforms.html` | Platforms and stream keys |
| `:8888/chat-overlay.html` | Floating chat bubbles |
| `:8888/chat.html` | Unified chat reader |

## Chat Commands

| Command | Description |
|---------|-------------|
| `!addtask` / `!task` / `!add` | Add task(s) — comma-separated for multiple |
| `!done` / `!complete` | Mark task(s) complete |
| `!undone` / `!undo` | Unmark a task |
| `!remove` / `!rm` | Delete task(s) |
| `!clear` | Remove completed tasks |
| `!tasks` / `!list` | Show task list |
| `!np` / `!song` | Now playing (Last.fm) |
| `!stretch` | Random stretch exercise |
| `!help` | Show commands |

## Documentation

See [HOW-TO.md](HOW-TO.md) for the complete guide covering OBS setup, browser studio, analytics, scheduling, recording, guest invites, and the full API reference.

## StreamHQ Cloud

Want a managed experience? [StreamHQ Cloud](https://app.streamhq.io) adds:

- Web dashboard with analytics and scheduling UI
- Browser-based streaming studio (no OBS required)
- Guest invite system
- Customer documentation portal
- Managed hosting — no Docker or servers to maintain

## License

This project is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0).

You are free to self-host, modify, and distribute this software. If you run a modified version as a network service, you must make your source code available under the same license.
