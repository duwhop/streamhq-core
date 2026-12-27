# Stream HQ — How To Guide

> Last updated: March 23, 2026

Stream HQ is a self-hosted multi-platform streaming infrastructure. This guide covers everything you need to stream to multiple platforms simultaneously, manage chat, use overlays, schedule streams, and more.

---

## Table of Contents

1. [Quick Start (5 minutes)](#quick-start)
2. [Architecture Overview](#architecture)
3. [Platforms and Stream Keys](#platforms-and-stream-keys)
4. [OBS Setup](#obs-setup)
5. [Browser Studio (No OBS)](#browser-studio)
6. [Chat System](#chat-system)
7. [Overlays for OBS](#overlays)
8. [Dashboard](#dashboard)
9. [Analytics](#analytics)
10. [Stream Scheduling](#scheduling)
11. [Pre-Recorded Playback](#playback)
12. [Cloud Recording](#recording)
13. [Guest Invites](#guests)
14. [Discord Announcements](#discord-announcements)
15. [Chat Commands](#commands)
16. [API Reference](#api)
17. [Troubleshooting](#troubleshooting)

---

## Quick Start

### Prerequisites
- Docker and Docker Compose installed
- OBS Studio (or use the Browser Studio)
- Twitch and/or YouTube stream keys

### 1. Clone and configure

```bash
cd /opt/streamhq   # or wherever you want to install
cp chat-bridge/.env.example chat-bridge/.env
cp relay/nginx.conf.example relay/nginx.conf
```

### 2. Edit `.env` with your credentials

```env
# Required
TWITCH_ENABLED=true
TWITCH_CHANNEL=YourTwitchUsername
TWITCH_BOT_USERNAME=YourTwitchUsername
TWITCH_OAUTH=oauth:your_twitch_oauth_token

YOUTUBE_ENABLED=true
YOUTUBE_API_KEY=your_youtube_api_key

# Optional
KICK_ENABLED=false
FACEBOOK_ENABLED=false
INSTAGRAM_ENABLED=false
```

### 3. Set your access token

Put a long random password in `chat-bridge/.env` as `ACCESS_TOKEN`. You sign in with it to use the controls and the platforms page. `openssl rand -hex 24` makes a good one. Without it, the controls stay locked.

### 4. Start everything

```bash
docker compose up -d
```

### 5. Add your platforms and point OBS to your relay

Open `http://your-server:8888/platforms.html`, sign in and add the name you stream under. Then paste a stream key for each platform. The page also shows the server address and the private stream key to put in OBS under Settings, Stream (Service: Custom).

That's it! Your stream is sent to every platform that is switched on.

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                    Your Server                       │
│                                                      │
│  ┌──────────────┐   ┌───────────────┐               │
│  │  RTMP Relay   │   │  Chat Bridge  │               │
│  │  (nginx-rtmp) │   │  (Node.js)    │               │
│  │  Port: 1935   │   │  WS: 9090     │               │
│  │               │   │  API: 9091    │               │
│  │  Receives OBS ├──►│               │               │
│  │  stream and   │   │  Aggregates   │               │
│  │  fans out to: │   │  chat from    │               │
│  │  - Twitch     │   │  all platforms│               │
│  │  - YouTube    │   │               │               │
│  │  - Kick       │   │  Manages:     │               │
│  │  - Facebook   │   │  - Overlay    │               │
│  │  - Instagram  │   │  - Timer      │               │
│  │  - Custom     │   │  - Tasks      │               │
│  └──────────────┘   │  - Analytics   │               │
│                      │  - Recording   │               │
│  ┌──────────────┐   │  - Scheduling  │               │
│  │ Overlay Server│   │  - Studio     │               │
│  │ (nginx)       │   └───────────────┘               │
│  │ Port: 8888    │                                    │
│  │ Serves HTML   │                                    │
│  └──────────────┘                                    │
└─────────────────────────────────────────────────────┘

OBS ──RTMP──► Relay ──push──► Twitch, YouTube, Kick, etc.
                │
                └──► Chat Bridge ──WS──► Overlay (in OBS)
                                   │
                                   └──► Dashboard (in browser)
```

### Services

| Service | Port | Purpose |
|---------|------|---------|
| RTMP Relay | 1935 (RTMP), 8090 (stats, server only) | Receives your stream and pushes to all platforms |
| Chat Bridge | 9090 (WebSocket), 9091 (REST) | Aggregates chat, manages overlay state, analytics, recording |
| Overlay Server | 8888 (HTTP) | Serves all HTML pages (overlay, dashboard, studio, etc.) |

---

## Platforms and Stream Keys

Open `http://your-server:8888/platforms.html`. For each name you stream under you can add keys for YouTube, Twitch, Facebook, Instagram, Kick and TikTok, and switch each one on or off, also while you are live. Changing one platform doesn't touch the others.

- **OBS key.** Each name has its own private key for OBS. It decides which name's platforms get the stream. OBS is refused without it.
- **Platform keys** are saved on your server, in the `stream-keys` Docker volume, and are never shown again. To change one, paste a new one over it. While you are live, the key is also visible in the server's process list, so don't give people you don't trust a login on that server.
- **Use https if the page is not on your own computer.** Otherwise someone on the same network could read a key as you type it.
- **If a platform drops or refuses the stream,** its card says why and StreamHQ keeps trying.
- **Upload.** The server sends one full copy to each platform. At 6 Mbps, six platforms need about 36 Mbps and 16 GB an hour.

| Platform | What you need |
|----------|---------------|
| YouTube | A verified channel. Turn on Auto-start in YouTube Studio, or press Go live each time |
| Twitch | The Primary Stream Key. Twitch takes up to 6 Mbps and wants quality at least as good as on your other platforms |
| Facebook | An account at least 60 days old and 100 followers. Turn on the persistent stream key |
| Instagram | A public professional account with 1,000 followers. A new key for every stream, and you press Go live on Instagram. Made for vertical video |
| Kick | The address and key from your dashboard. Up to 8 Mbps |
| TikTok | An account that TikTok has approved for streaming software. A new address and key for every stream |

StreamHQ sends every platform the same picture, so a wide stream stays wide on Instagram and TikTok.

### Moving From Keys in `relay/nginx.conf`

Older setups had the keys in `relay/nginx.conf`, and they keep working with that file. To move, while you are offline:

1. Set `ACCESS_TOKEN` in `chat-bridge/.env`.
2. Replace `relay/nginx.conf` with a copy of `relay/nginx.conf.example`.
3. Run `docker compose up -d --build --force-recreate`.
4. Add your keys on the platforms page and put the new server address and stream key in OBS.

---

## OBS Setup

### Adding the RTMP Relay

1. Open OBS → Settings → Stream
2. **Service:** Custom
3. **Server** and **Stream Key:** copy both from `http://your-server:8888/platforms.html`
4. Click OK

### Adding the Overlay

1. In OBS, add a **Browser Source**
2. **URL:** `http://your-server:8888?obs=1`
3. **Width:** 1920, **Height:** 1080
4. Check "Shutdown source when not visible"
5. Check "Refresh browser when scene becomes active"

### Adding Chat Bubbles

1. Add another **Browser Source**
2. **URL:** `http://your-server:8888/chat-overlay.html?max=6&duration=8000&pos=bottom-left`
3. **Width:** 600, **Height:** 400
4. Make sure background is transparent

#### Chat Overlay URL Parameters

| Parameter | Default | Description |
|-----------|---------|-------------|
| `max` | 6 | Maximum visible messages |
| `duration` | 8000 | Time before message fades (ms) |
| `pos` | bottom-left | Position: `bottom-left`, `bottom-right`, `top-left`, `top-right` |

---

## Browser Studio

Stream directly from your browser — no OBS required.

1. Open `http://your-server:8888/studio.html`
2. Click the **Camera** thumbnail to enable your webcam
3. Click the **Screen** thumbnail to share your screen
4. Choose a **Scene** from the sidebar:
   - **Camera** — Full-screen webcam
   - **Screen** — Full-screen screen share
   - **PiP** — Screen share with small webcam in corner
   - **Side by Side** — Webcam and screen share split 50/50
5. Set your **Resolution** (480p, 720p, or 1080p)
6. Click **GO LIVE** to start streaming

### How It Works

The browser captures your camera and screen, composites them on a canvas, and sends the video over WebSocket to the server. The server re-encodes it with ffmpeg and pushes it to the RTMP relay.

### Limitations

- Higher latency than OBS (2-5 seconds glass-to-glass)
- CPU-intensive on your local machine (canvas compositing)
- 720p recommended (1080p may struggle on older machines)
- Audio from microphone only (no desktop audio capture in some browsers)

---

## Chat System

### Unified Chat Reader

Open `http://your-server:8888/chat.html` in a separate browser window to see all platform chat in one place.

- Every message shows the time it was sent, the platform it came from, and who sent it
- Messages from all platforms are in one list, in the order they were sent
- A button for each platform shows whether it's connected. Click it to see only that platform
- The last 200 messages come back when you reload the page. They're cleared when the bridge restarts
- Scrolls by itself, and stops while you scroll up to read

### How Chat Works

| Platform | How it's read | What you need |
|----------|---------------|---------------|
| Twitch | Live connection | `TWITCH_CHANNEL`. No login needed to read chat. |
| YouTube | Checked about every 10 seconds | A YouTube Data API key and `YOUTUBE_CHANNEL`. Finds public streams by itself. |
| Kick | Live connection | `KICK_CHANNEL_ID`, your chatroom ID. Uses the Kick website's own connection, which isn't an official API, so Kick can break it without notice |
| Facebook | Checked every 8 seconds | A Meta developer app and a Page access token. For streams on a Page, not a personal profile |
| Instagram | Checked every 10 seconds | A professional account linked to a Facebook Page, a Meta developer app and that Page's access token |

#### Streaming under several names

The chat follows the name you're streaming as, on every platform. The **Streaming as** menu on the chat page shows that name. Pick another one there before a stream starts, or if the wrong one shows. Sign in on the platforms page (`/platforms.html`) first. Signed-out viewers can read the chat, but not change the name.

Facebook and Instagram need their own token for each name. Add the name to the setting, in capitals and with `_` for spaces and symbols, for example `FACEBOOK_PAGE_ACCESS_TOKEN_MYNAME`. Without one, that platform stays off for that name.

All messages are broadcast over WebSocket (port 9090) to all connected clients (overlay, dashboard, chat reader).

---

## Overlays

### Main Overlay (`/?obs=1`)

The main overlay includes:
- **Pomodoro Timer** — Focus/break cycles with presets (stream: 45/10, classic: 25/5, deep: 50/10)
- **Task List** — Add tasks from chat or the overlay controller
- **Now Playing** — Shows current track from Last.fm
- **Chat Feed** — Recent chat messages on screen
- **Command Bar** — Shows latest chat commands

### Widget Visibility

Click the **WIDGETS** button in the overlay header to toggle individual widgets on/off:
- Timer
- Now Playing
- Task List
- Chat Feed
- Command Bar

Hidden widgets still run in the background — they're just not displayed.

### Chat Overlay (`/chat-overlay.html`)

Floating bubble-style chat messages for OBS. Configurable position and timing via URL parameters.

---

## Dashboard

Open `http://your-server:8888/dashboard.html` and enter the access token (your `ACCESS_TOKEN`).

### Overview Tab

- **Stream Health** — Inbound/outbound bitrate, resolution, total data, uptime
- **Platforms** — Connection status for each platform
- **Live Chat** — Real-time chat feed
- **Recordings** — List of recorded files with sizes and dates
- **Overlay Links** — Quick-copy URLs for all overlay pages

### Analytics Tab

- **Session Stats** — Viewers, chat total, chat rate, peak moments
- **Viewer Chart** — Real-time viewer count graph
- **Chat by Platform** — Breakdown with percentages
- **Top Chatters** — Leaderboard
- **Peak Moments** — Auto-detected chat surges
- **Session History** — Past sessions with export

### Schedule Tab

- **Add Stream** — Schedule upcoming streams with title, date/time, recurring pattern
- **Playback Controls** — Start/stop pre-recorded playback
- **Event List** — Upcoming, live, completed, and cancelled events

---

## Analytics

Analytics sessions track everything that happens during a stream:

- **Chat metrics:** Total messages, per-platform breakdown, chat rate (msgs/min), top chatters, command count
- **Viewer counts:** Current viewers, peak viewers, 30-second polling from Twitch and YouTube
- **Peak moments:** Auto-detected when chat rate hits 2x the rolling average

### Auto-Start

Analytics sessions automatically start when the RTMP relay detects an incoming stream, and end 60 seconds after the stream stops. You can also manually start/stop sessions from the dashboard.

### Export

Click **EXPORT** on any session in the history to download the full JSON data.

---

## Scheduling

### Adding a Scheduled Stream

1. Go to Dashboard → Schedule tab
2. Fill in the form:
   - **Title:** Name of your stream
   - **Start Time:** When you plan to go live
   - **End Time:** (Optional) When to auto-stop
   - **Recurring:** One-time, daily, weekly, or monthly
   - **Pre-Recorded File:** (Optional) Play a recording instead of live
3. Click **ADD TO SCHEDULE**

### What Happens Automatically

- **15 min before:** Pre-stream countdown overlay appears on the main overlay
- **At start time:** Recording auto-starts, analytics session begins
- **At end time:** Recording stops, analytics session ends, playback stops (if pre-recorded)
- **Recurring:** Next occurrence is auto-scheduled

### Conflict Detection

You can't schedule two streams that overlap. The system will warn you.

---

## Playback

Play pre-recorded videos through the RTMP relay as if they were live.

### From the Dashboard

- **Play All Recordings** — Plays all MP4 files in order
- **Loop All** — Plays all recordings on repeat
- **Shuffle + Loop** — Random order, continuous play

### From the API

```bash
# Start playing a specific file
curl -X POST http://your-server:9091/playback/start \
  -H 'Content-Type: application/json' \
  -d '{"file": "stream-2026-03-22T14-00-00-000.mp4", "loop": true}'

# Stop playback
curl -X POST http://your-server:9091/playback/stop
```

### How It Works

ffmpeg reads the video at native framerate (`-re` flag) and pushes it to the RTMP relay. To viewers on Twitch/YouTube, it looks like a live stream.

---

## Recording

### Starting a Recording

- **Dashboard:** Click the REC button in the Stream Health card
- **API:** `POST http://your-server:9091/recording/start`
- **Automatic:** Recordings auto-start when a scheduled stream begins

### Recording Details

- **Format:** MP4, segmented every hour for crash safety
- **Codec:** Copy (no transcoding — fast, low CPU)
- **Storage:** Docker volume at `/recordings`
- **Cleanup:** Recordings older than 7 days are auto-deleted daily

### Listing Recordings

- **Dashboard:** Recordings card shows all files
- **API:** `GET http://your-server:9091/recordings`

---

## Guests

### Inviting a Guest

1. Open the Browser Studio (`/studio.html`)
2. In the sidebar, click **CREATE ROOM**
3. Copy the invite link and send it to your guest
4. Guest opens the link, clicks **JOIN STREAM**

### Host Controls

- **Mute:** Toggle a guest's microphone
- **Kick:** Remove a guest from the room
- **Layout:** Change how guests appear (side-by-side, PiP, grid)

### Guest Experience

Guests only need a browser — no software install. They grant camera/mic access and join with one click.

### Limitations

- Maximum 3 guests per room
- Guests need a modern browser (Chrome, Firefox, Edge)
- Audio and video are shared with the host but not yet composited into the stream canvas (WebRTC integration pending)

---

## Discord Announcements

When you go live, StreamHQ posts one message in your Discord channel with your streamer name, what you are streaming and links to watch.

### Setup

1. **Make a webhook in Discord.** Open the channel's settings → **Integrations** → **Webhooks** → **New Webhook** → **Copy Webhook URL**. You need the Manage Webhooks permission.
2. **Add it to `chat-bridge/.env` on your server.** Treat the address like a password: anyone who has it can post in your channel.

```env
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
STREAMER_NAME=Your streamer name
DISCORD_WATCH_LINKS=https://www.youtube.com/@you/live,https://kick.com/you
DISCORD_MENTION=
```

3. **Reload the settings:** `docker compose up -d --force-recreate chat-bridge`
4. **Send a test.** Open `http://your-server:8888/`, click **NAMES** to check your name and channels, then **DISCORD** and **SEND TEST**.

Links to your channels are added for you. Set `DISCORD_MENTION` to `everyone`, `here` or a role ID to ping people. Tests never ping anyone.

### The Names You Stream Under

If you stream under more than one name, add each one in the control page's **NAMES** panel, with its own Twitch, YouTube and Kick channels and any other links. The announcement uses the name and links you are streaming as. It never uses your Discord name.

StreamHQ finds the name in this order:

1. The one you picked in the **NAMES** panel. A pick lasts for one stream, then goes back to automatic.
2. The one whose OBS key you are streaming with, from the platforms page. With an older `relay/nginx.conf`, it is the one that matches the application in your OBS server address: `rtmp://your-server:1935/yourname` matches the entry whose OBS server address name, streamer name or Twitch channel is `yourname`.
3. The last one used.

If you stop one stream and start another under a different name, the second one gets its own announcement.

Until you add a name, StreamHQ uses `STREAMER_NAME`, `TWITCH_CHANNEL` and `DISCORD_WATCH_LINKS` from `chat-bridge/.env`. After that it only uses the list, which is saved in `/recordings/streamer-names.json`.

### Playing With Others

Type their gamer tags in the **DISCORD** panel's **Playing with** box, separated by commas, before you go live. The message then says "**You** ft **Tag1**, **Tag2** is live!". Leave the box empty and there is no "ft". The box clears after each stream, and tags typed there never ping anyone. It takes up to 10 tags.

### What It Says You Are Streaming

StreamHQ uses the first of these it finds:

1. The title and category you typed in the **DISCORD** panel. They are used for one stream, then cleared.
2. The title of a scheduled stream that starts within 30 minutes of you going live.
3. The current title and category on that name's Twitch channel. This needs `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, or `TWITCH_OAUTH_TOKEN`.

If it finds nothing, the message only says that you are live.

### When It Posts

- About 30 seconds after your stream reaches the relay, so a quick connection test is not announced.
- Once per stream. If your connection drops and comes back within 10 minutes, or the chat bridge restarts, it does not post again.
- If Discord is busy or down, it tries up to 5 times. The **DISCORD** panel shows the last problem.

If you are live and nothing is posted, check that `relay/nginx.conf` starts with `worker_processes 1;`. With more workers, StreamHQ often can't see your stream. After changing it, run `docker compose up -d --force-recreate rtmp-relay`. This cuts off a running stream, so do it while you are offline.

---

## Chat Commands

Viewers can use these commands from any platform:

| Command | Example | Description |
|---------|---------|-------------|
| `!addtask` / `!task` / `!add` | `!addtask Fix the login bug` | Add a task to the task list |
| `!done` / `!complete` | `!done 3` | Mark task #3 as complete |
| `!undone` / `!undo` | `!undone 3` | Unmark task #3 |
| `!remove` / `!rm` | `!remove 3` | Remove task #3 |
| `!clear` | `!clear` | Remove all completed tasks |
| `!tasks` / `!list` | `!tasks` | Show current tasks |
| `!np` / `!song` / `!nowplaying` | `!np` | Show current playing song |
| `!stretch` | `!stretch` | Show a random stretch |
| `!help` | `!help` | Show available commands |

### Multiple items
```
!addtask Fix bug, Write tests, Update docs
!done 1,2,3
```

---

## API Reference

Base URL: `http://your-server:9091`

Every request except `/health` needs your access token: `curl -H "Authorization: Bearer YOUR_ACCESS_TOKEN" ...`

### Status & Health

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Simple health check |
| `/health/full` | GET | Comprehensive health check (all services) |
| `/status` | GET | Full bridge status with overlay state |
| `/stats` | GET | RTMP relay stream stats |

### Recording

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/recording/start` | POST | Start recording |
| `/recording/stop` | POST | Stop recording |
| `/recording/status` | GET | Recording state |
| `/recordings` | GET | List all recordings |

### Analytics

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/analytics/current` | GET | Current session stats |
| `/analytics/sessions` | GET | Session history |
| `/analytics/session/start` | POST | Start session manually. Body: `{ "title": "..." }` |
| `/analytics/session/end` | POST | End current session |
| `/analytics/export/:id` | GET | Export full session data as JSON |

### Discord & Streamer Names

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/dashboard/discord` | GET | Announcement status and what you're streaming |
| `/dashboard/discord` | POST | Set what you're streaming and who with. Fields you leave out don't change. Body: `{ "title": "...", "category": "...", "guests": "tag1, tag2" }` |
| `/dashboard/discord/test` | POST | Post a test message (once every 30 seconds) |
| `/dashboard/names` | GET | The names you stream under, and which one is active |
| `/dashboard/names` | POST | Replace the list. Body: `{ "names": [{ "name": "...", "twitch": "..." }] }` |
| `/dashboard/names/active` | POST | Pick the active name. An empty `id` goes back to automatic. Body: `{ "id": "..." }` |

### Schedule

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/schedule` | GET | All events |
| `/schedule` | POST | Add event. Body: `{ "title", "startTime", "endTime?", "recurring?", "playbackFile?" }` |
| `/schedule/upcoming` | GET | Future events only |
| `/schedule/next` | GET | Next upcoming event |
| `/schedule/:id` | DELETE | Cancel an event |

### Playback

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/playback/start` | POST | Start playback. Body: `{ "file?", "files?", "loop?", "shuffle?" }` |
| `/playback/stop` | POST | Stop playback |
| `/playback/status` | GET | Playback state |

### Studio

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/studio/status` | GET | Studio streaming state and rooms |
| `ws://server:9091/studio?role=host` | WS | Studio WebSocket (binary media + JSON control) |
| `ws://server:9091/studio?role=guest&room=xxx` | WS | Guest WebSocket |

### Commands

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/command` | POST | Inject a chat command. Body: `{ "platform", "username", "message" }` |

---

## Troubleshooting

### Stream not reaching platforms

1. Check relay is running: `docker compose ps`
2. Check relay stats, on the server itself: `curl http://localhost:8090/stat`. With keys in `relay/nginx.conf` the output includes them, so don't share it
3. Look at the platform's card on `http://your-server:8888/platforms.html`. It says what went wrong
4. Check the logs: `docker compose logs rtmp-relay stream-sender`

### Chat not showing up

1. Check bridge is running: `curl http://localhost:9091/health`
2. Check platform connections: `curl http://localhost:9091/status`
3. For YouTube: Verify `YOUTUBE_ENABLED=true` and API key is valid
4. For Twitch: Verify OAuth token hasn't expired, or leave `TWITCH_BOT_USERNAME` empty to read chat without a login
5. Open `chat.html`: a platform with a problem shows the reason under the buttons

### Docker `.env` changes not taking effect

`docker compose restart` **does not** reload `.env` files. Use:

```bash
docker compose up -d --force-recreate chat-bridge
```

### Code changes not taking effect

The Dockerfile copies code at build time. After changing `.js` files:

```bash
docker compose build --no-cache chat-bridge
docker compose up -d --force-recreate chat-bridge
```

### YouTube API quota exceeded

YouTube Data API v3 has a daily quota of 10,000 units per key. Looking for live streams uses about 2,000 a day, and reading chat uses about 1,800 an hour while you're live, so there's room for about 4 hours. If chat stops with a quota error, it starts again when the quota resets. For longer streams:
- Increase the 10-second wait for YouTube in `chat-bridge/live-chat.js`
- Apply for higher quota in Google Cloud Console

### Overlay not connecting

1. Check WebSocket URL matches your server address
2. If behind nginx reverse proxy, ensure WebSocket upgrade is configured
3. Check browser console for connection errors

### Recording fails to start

1. Ensure ffmpeg is installed: `docker exec chat-bridge ffmpeg -version`
2. Check there's an active RTMP stream to record
3. Check disk space: `docker exec chat-bridge df -h /recordings`

---

## Docker Commands Cheat Sheet

```bash
# Start all services
docker compose up -d

# View logs
docker compose logs -f chat-bridge
docker compose logs -f rtmp-relay

# Rebuild after code changes
docker compose build --no-cache chat-bridge
docker compose up -d --force-recreate chat-bridge

# Check container health
docker compose ps

# Stop everything
docker compose down

# View recording files
docker exec chat-bridge ls -la /recordings/
```

---

## Pages & URLs

| URL | Description |
|-----|-------------|
| `:8888/?obs=1` | Main overlay for OBS |
| `:8888/chat-overlay.html` | Floating chat bubbles for OBS |
| `:8888/chat.html` | Unified chat reader (for you) |
| `:8888/dashboard.html` | Stream dashboard (sign in with your `ACCESS_TOKEN`) |
| `:8888/studio.html` | Browser-based streaming studio |
| `:8888/guest.html?room=xxx` | Guest join page |
| `:8888/app.html` | Landing page / user dashboard |
| `:8888/content-tracker.html` | Content pipeline tracker |
| `:9091/health/full` | Full health check JSON |
