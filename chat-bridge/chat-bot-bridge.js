// ═══════════════════════════════════════════════════════════
// STREAM CHAT BOT BRIDGE v3
// ═══════════════════════════════════════════════════════════
// Cross-platform command relay: Twitch, YouTube, Kick,
// Facebook, and Instagram → Stream HQ Overlay
//
// Also acts as the SINGLE SOURCE OF TRUTH for overlay state.
// All overlay instances (controller + display) connect here.
// State changes go through the bridge, which stores them
// and broadcasts to all connected clients.
//
// Architecture:
//   Twitch Chat ────┐
//   YouTube Chat ───┤
//   Kick Chat ──────┼──► Bot Bridge ──► ALL Overlay Instances
//   Facebook Chat ──┤       ↕
//   Instagram Chat ─┘   REST API ◄──► RTMP Relay Stats
//                          ↕
//                   Overlay State (timer, tasks, track, etc.)
//
// Setup:
//   npm install
//   cp .env.example .env  (fill in credentials)
//   node chat-bot-bridge.js
// ═══════════════════════════════════════════════════════════

const crypto = require('crypto');
const http = require('http');
const WebSocket = require('ws');
const tmi = require('tmi.js');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const { createDestinations } = require('./destinations');
const { createDiscord } = require('./discord');
const { createStreamerNames, parsePublishers } = require('./streamer-names');
require('dotenv').config();
const access = require('./access');

// ═══════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════
const C = {
  wsPort: parseInt(process.env.WS_PORT || '9090'),
  apiPort: parseInt(process.env.API_PORT || '9091'),
  rtmpStatsUrl: process.env.RTMP_STATS_URL || 'http://rtmp-relay:8080/health',

  // Twitch
  twitchEnabled: process.env.TWITCH_ENABLED === 'true',
  twitchChannel: process.env.TWITCH_CHANNEL || '',
  twitchBotUsername: process.env.TWITCH_BOT_USERNAME || '',
  twitchOAuth: process.env.TWITCH_OAUTH_TOKEN || '',

  // YouTube
  youtubeEnabled: process.env.YOUTUBE_ENABLED === 'true',
  youtubeApiKey: process.env.YOUTUBE_API_KEY || '',
  youtubeLiveChatId: process.env.YOUTUBE_LIVE_CHAT_ID || '',

  // Kick
  kickEnabled: process.env.KICK_ENABLED === 'true',
  kickChannelId: process.env.KICK_CHANNEL_ID || '',

  // Facebook
  facebookEnabled: process.env.FACEBOOK_ENABLED === 'true',
  facebookPageToken: process.env.FACEBOOK_PAGE_ACCESS_TOKEN || '',
  facebookLiveVideoId: process.env.FACEBOOK_LIVE_VIDEO_ID || '',

  // Instagram (via Facebook Graph API)
  instagramEnabled: process.env.INSTAGRAM_ENABLED === 'true',
  instagramPageToken: process.env.INSTAGRAM_PAGE_ACCESS_TOKEN || '',
  instagramLiveMediaId: process.env.INSTAGRAM_LIVE_MEDIA_ID || '',
};

// The names you stream under, and which one is active
const names = createStreamerNames(process.env);

// Where each name's stream is sent, and the stream keys
const destinations = createDestinations(process.env, names);

// ═══════════════════════════════════════════
// ANALYTICS ENGINE
// ═══════════════════════════════════════════
const ANALYTICS_DIR = process.env.ANALYTICS_DIR || '/recordings';
const analyticsFile = path.join(ANALYTICS_DIR, 'analytics.json');

const analytics = {
  sessions: [],         // Historical session summaries
  currentSession: null, // Active session data
  _viewerPollInterval: null,

  load() {
    try {
      if (fs.existsSync(analyticsFile)) {
        const data = JSON.parse(fs.readFileSync(analyticsFile, 'utf8'));
        this.sessions = data.sessions || [];
        console.log(`[Analytics] Loaded ${this.sessions.length} historical sessions`);
      }
    } catch (e) { console.error('[Analytics] Load error:', e.message); }
  },

  save() {
    try {
      fs.writeFileSync(analyticsFile, JSON.stringify({ sessions: this.sessions }, null, 2));
    } catch (e) { console.error('[Analytics] Save error:', e.message); }
  },

  startSession(title = '') {
    if (this.currentSession) this.endSession();
    this.currentSession = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      title: title || `Stream ${new Date().toLocaleDateString()}`,
      startedAt: Date.now(),
      endedAt: null,
      chatMessages: 0,
      chatByPlatform: {},
      uniqueChatters: new Set(),
      commands: 0,
      peakViewers: 0,
      currentViewers: 0,
      viewerSnapshots: [],     // { timestamp, total, byPlatform }
      chatTimeline: [],        // [{ ts, platform, username }] — last 500 for rate calc
      peakMoments: [],         // { ts, type, value, context }
      topChatters: {},         // username -> count
    };
    console.log(`[Analytics] Session started: ${this.currentSession.title}`);
    this._startViewerPolling();
    return this.currentSession;
  },

  endSession() {
    if (!this.currentSession) return null;
    const s = this.currentSession;
    s.endedAt = Date.now();
    const summary = {
      id: s.id,
      title: s.title,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      duration: s.endedAt - s.startedAt,
      chatTotal: s.chatMessages,
      chatByPlatform: s.chatByPlatform,
      uniqueChatters: s.uniqueChatters.size,
      commands: s.commands,
      viewerPeak: s.peakViewers,
      viewerSnapshots: s.viewerSnapshots,
      peakMoments: s.peakMoments,
      topChatters: Object.entries(s.topChatters)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([user, count]) => ({ user, count })),
    };
    this.sessions.push(summary);
    if (this.sessions.length > 50) this.sessions.shift();
    this.save();
    console.log(`[Analytics] Session ended: ${s.id}, ${s.chatMessages} messages, ${s.uniqueChatters.size} unique chatters`);
    this._stopViewerPolling();
    this.currentSession = null;
    return summary;
  },

  trackChat(platform, username) {
    if (!this.currentSession) return;
    const s = this.currentSession;
    s.chatMessages++;
    s.chatByPlatform[platform] = (s.chatByPlatform[platform] || 0) + 1;
    s.uniqueChatters.add(`${platform}:${username}`);
    s.topChatters[username] = (s.topChatters[username] || 0) + 1;

    // Timeline for rate calculation
    const now = Date.now();
    s.chatTimeline.push({ ts: now, platform, username });
    if (s.chatTimeline.length > 500) s.chatTimeline.shift();

    // Peak detection
    this._detectChatPeak(now);
  },

  trackCommand() {
    if (!this.currentSession) return;
    this.currentSession.commands++;
  },

  trackViewers(total, byPlatform) {
    if (!this.currentSession) return;
    const s = this.currentSession;
    s.currentViewers = total;
    if (total > s.peakViewers) s.peakViewers = total;
    s.viewerSnapshots.push({ timestamp: Date.now(), total, byPlatform });
    if (s.viewerSnapshots.length > 720) s.viewerSnapshots.shift();
  },

  _detectChatPeak(now) {
    const s = this.currentSession;
    if (!s || s.chatTimeline.length < 10) return;
    const oneMinAgo = now - 60000;
    const currentRate = s.chatTimeline.filter(m => m.ts > oneMinAgo).length;
    const sessionMinutes = Math.max(1, (now - s.startedAt) / 60000);
    const avgRate = s.chatMessages / sessionMinutes;
    if (currentRate >= avgRate * 2 && currentRate >= 5) {
      const lastPeak = s.peakMoments[s.peakMoments.length - 1];
      if (!lastPeak || now - lastPeak.ts > 120000) {
        s.peakMoments.push({
          ts: now,
          type: 'chat_surge',
          value: currentRate,
          context: `${currentRate} msgs/min (avg: ${avgRate.toFixed(1)})`,
        });
        console.log(`[Analytics] Peak moment: ${currentRate} msgs/min (avg ${avgRate.toFixed(1)})`);
      }
    }
  },

  // Dashboard-compatible stats (used by GET /analytics/current)
  getCurrentStats() {
    if (!this.currentSession) return null;
    const s = this.currentSession;
    const now = Date.now();
    const oneMinAgo = now - 60000;
    const chatRate = s.chatTimeline.filter(m => m.ts > oneMinAgo).length;
    const topChatters = Object.entries(s.topChatters)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([user, count]) => ({ user, count }));

    return {
      sessionId: s.id,
      title: s.title,
      duration: now - s.startedAt,
      chat: {
        total: s.chatMessages,
        rate: chatRate,
        byPlatform: s.chatByPlatform,
        commands: s.commands,
        topChatters,
      },
      viewers: {
        current: s.currentViewers || 0,
        peak: s.peakViewers,
        timeline: s.viewerSnapshots.slice(-60), // Last 30 min
      },
      peaks: s.peakMoments.slice(-20),
    };
  },

  getSessionHistory() {
    return this.sessions.map(s => ({
      id: s.id,
      title: s.title || `Session ${s.id}`,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      duration: s.duration,
      chatTotal: s.chatTotal || s.chatMessages || 0,
      viewerPeak: s.viewerPeak || s.peakViewers || 0,
      peakCount: (s.peakMoments || []).length,
    }));
  },

  exportSession(sessionId) {
    if (this.currentSession && this.currentSession.id === sessionId) {
      return this.getCurrentStats();
    }
    return this.sessions.find(s => s.id === sessionId) || null;
  },

  _startViewerPolling() {
    this._stopViewerPolling();
    const poll = async () => {
      let total = 0;
      const byPlatform = {};
      if (C.twitchEnabled && C.twitchChannel) {
        try {
          const res = await fetch(`https://tmi.twitch.tv/group/user/${C.twitchChannel.toLowerCase()}/chatters`);
          if (res.ok) {
            const data = await res.json();
            byPlatform.twitch = data.chatter_count || 0;
            total += byPlatform.twitch;
          }
        } catch {}
      }
      if (C.youtubeEnabled && C.youtubeApiKey) {
        try {
          const res = await fetch(
            `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=statistics&broadcastStatus=active&key=${C.youtubeApiKey}`
          );
          if (res.ok) {
            const data = await res.json();
            const count = parseInt(data.items?.[0]?.statistics?.concurrentViewers || '0');
            byPlatform.youtube = count;
            total += count;
          }
        } catch {}
      }
      this.trackViewers(total, byPlatform);
      sendToOverlay({ type: 'viewer_counts', total, byPlatform, timestamp: Date.now() });
    };
    poll();
    this._viewerPollInterval = setInterval(poll, 30000);
  },

  _stopViewerPolling() {
    if (this._viewerPollInterval) {
      clearInterval(this._viewerPollInterval);
      this._viewerPollInterval = null;
    }
  },
};

analytics.load();

// Auto-detect stream start/stop via RTMP stats
let _lastStreamLive = false;
setInterval(() => {
  const isLive = state.lastRtmpStats?.live || false;
  if (isLive && !_lastStreamLive) {
    if (!analytics.currentSession) {
      analytics.startSession();
      console.log('[Analytics] Auto-started session (RTMP stream detected)');
    }
  } else if (!isLive && _lastStreamLive) {
    setTimeout(() => {
      if (!state.lastRtmpStats?.live && analytics.currentSession) {
        analytics.endSession();
        console.log('[Analytics] Auto-ended session (RTMP stream stopped)');
      }
    }, 60000);
  }
  _lastStreamLive = isLive;
}, 10000);

// ═══════════════════════════════════════════
// PLATFORM STATE (connection tracking)
// ═══════════════════════════════════════════
const state = {
  platforms: {},
  commandCount: 0,
  startTime: Date.now(),
  lastRtmpHealth: null,
};

function setPlatformStatus(platform, status, detail = '') {
  state.platforms[platform] = { status, detail, updatedAt: Date.now() };
  console.log(`  ${platformIcon(platform)} ${platform}: ${status}${detail ? ' — ' + detail : ''}`);
}

function platformIcon(p) {
  return { twitch: '🟣', youtube: '🔴', kick: '🟢', facebook: '🔵', instagram: '🟠', system: '⚙️' }[p] || '⬜';
}

// ═══════════════════════════════════════════
// OVERLAY STATE (single source of truth)
// ═══════════════════════════════════════════
const PRESETS = {
  classic: { label: 'Classic', focus: 25, exercise: 3, short: 5, long: 15, rounds: 4 },
  deep:    { label: 'Deep Work', focus: 50, exercise: 5, short: 10, long: 20, rounds: 4 },
  sprint:  { label: 'Sprint', focus: 15, exercise: 2, short: 3, long: 10, rounds: 6 },
  stream:  { label: 'Stream', focus: 45, exercise: 5, short: 8, long: 20, rounds: 4 },
};

let taskIdCounter = 4;
let overlayState = {
  tasks: [
    { id: 1, text: 'Set up multi-stream relay', done: true, user: 'Ketly', platform: 'local', doneAt: null },
    { id: 2, text: 'Build stream overlay', done: true, user: 'Ketly', platform: 'local', doneAt: null },
    { id: 3, text: 'Go live on YouTube + Twitch + Kick', done: false, user: 'Ketly', platform: 'local', doneAt: null },
  ],
  timer: {
    status: 'idle',      // idle | running | paused
    phase: 'focus',      // focus | exercise | shortBreak | longBreak
    secondsLeft: PRESETS.stream.focus * 60,
    totalSeconds: PRESETS.stream.focus * 60,
    round: 1,
    preset: 'stream',
    totalFocus: 0,
  },
  track: { title: 'Waiting for music...', artist: '', album: '', art: '' },
  isPlaying: false,
  soundOn: true,
  tickOn: false,
  panelOpacity: 85, // 0-100, controlled by streamer
};

let timerInterval = null;

// ═══════════════════════════════════════════
// TIMER ENGINE (server-side countdown)
// ═══════════════════════════════════════════
const PHASES = {
  focus:      { sound: 'focus' },
  exercise:   { sound: 'exercise' },
  shortBreak: { sound: 'break' },
  longBreak:  { sound: 'longbreak' },
};

function getMinutes(phase, preset) {
  const c = PRESETS[preset] || PRESETS.stream;
  if (phase === 'focus') return c.focus;
  if (phase === 'exercise') return c.exercise;
  if (phase === 'shortBreak') return c.short;
  return c.long;
}

function startPhase(phase) {
  const t = overlayState.timer;
  const secs = getMinutes(phase, t.preset) * 60;
  t.phase = phase;
  t.secondsLeft = secs;
  t.totalSeconds = secs;
  t.status = 'running';

  // Broadcast phase change with sound cue
  broadcastState({ playSound: PHASES[phase]?.sound || 'focus' });
  startTimerInterval();
}

function startTimerInterval() {
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const t = overlayState.timer;
    if (t.status !== 'running') return;

    t.secondsLeft--;

    if (t.secondsLeft <= 0) {
      t.secondsLeft = 0;
      skipPhase();
      return;
    }

    // Broadcast tick to all clients
    sendToOverlay({
      type: 'timer_tick',
      secondsLeft: t.secondsLeft,
      phase: t.phase,
      status: t.status,
    });
  }, 1000);
}

function skipPhase() {
  const t = overlayState.timer;
  const cfg = PRESETS[t.preset] || PRESETS.stream;

  if (t.phase === 'focus') {
    t.totalFocus += getMinutes('focus', t.preset);
    startPhase('exercise');
  } else if (t.phase === 'exercise') {
    if (t.round >= cfg.rounds) {
      startPhase('longBreak');
    } else {
      startPhase('shortBreak');
    }
  } else if (t.phase === 'shortBreak') {
    t.round++;
    startPhase('focus');
  } else {
    // longBreak done — full cycle complete
    t.round = 1;
    broadcastState({ playSound: 'complete' });
    startPhase('focus');
  }
}

function startTimer() {
  const t = overlayState.timer;
  if (t.status === 'idle') {
    t.round = 1;
    t.totalFocus = 0;
    startPhase('focus');
  } else if (t.status === 'paused') {
    t.status = 'running';
    startTimerInterval();
    broadcastState();
  }
}

function pauseTimer() {
  const t = overlayState.timer;
  if (t.status === 'running') {
    t.status = 'paused';
    clearInterval(timerInterval);
    broadcastState();
  }
}

function resetTimer() {
  const t = overlayState.timer;
  clearInterval(timerInterval);
  t.status = 'idle';
  t.phase = 'focus';
  t.round = 1;
  t.totalFocus = 0;
  const secs = getMinutes('focus', t.preset) * 60;
  t.secondsLeft = secs;
  t.totalSeconds = secs;
  broadcastState();
}

function changePreset(preset) {
  if (!PRESETS[preset]) return;
  const t = overlayState.timer;
  if (t.status !== 'idle') return; // Only change preset when idle
  t.preset = preset;
  const secs = getMinutes('focus', preset) * 60;
  t.secondsLeft = secs;
  t.totalSeconds = secs;
  broadcastState();
}

// ═══════════════════════════════════════════
// WEBSOCKET SERVER (overlay connects here)
// ═══════════════════════════════════════════
const wss = new WebSocket.Server({ port: C.wsPort });
const overlayClients = new Set();

function broadcastState(extra = {}) {
  sendToOverlay({
    type: 'state_sync',
    state: overlayState,
    ...extra,
  });
}

wss.on('connection', (ws, req) => {
  const authed = access.isAuthed(req); // Signed-out overlays can watch, not control
  console.log('📺 Overlay connected');
  overlayClients.add(ws);

  // Send full state snapshot on connect
  ws.send(JSON.stringify({
    type: 'state_sync',
    state: overlayState,
    platforms: state.platforms,
    commandCount: state.commandCount,
    uptime: Date.now() - state.startTime,
  }));

  ws.send(JSON.stringify({
    type: 'system',
    message: 'Chat bridge connected — listening on all platforms',
    platform: 'system',
  }));

  ws.on('close', () => {
    overlayClients.delete(ws);
    console.log('📺 Overlay disconnected');
  });

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data);

      // Overlay can request RTMP relay status
      if (msg.type === 'get_relay_status') {
        fetchRtmpHealth().then((health) => {
          ws.send(JSON.stringify({ type: 'relay_status', ...health }));
        });
      }

      // Everything below changes state or posts to chat
      if (!authed) return;

      // Overlay can send responses back to chat
      if (msg.type === 'chat_response') {
        broadcastToChat(msg.platform, msg.message);
      }

      // STATE UPDATE from controller overlay
      if (msg.type === 'state_update') {
        handleStateUpdate(msg, ws);
      }
    } catch (e) {}
  });
});

function handleStateUpdate(msg, senderWs) {
  const { action, payload } = msg;

  switch (action) {
    // ── Timer actions ──
    case 'timer_start':
      startTimer();
      break;
    case 'timer_pause':
      pauseTimer();
      break;
    case 'timer_reset':
      resetTimer();
      break;
    case 'timer_skip':
      skipPhase();
      break;
    case 'timer_preset':
      changePreset(payload.preset);
      break;

    // ── Sound toggles ──
    case 'set_sound':
      overlayState.soundOn = !!payload.soundOn;
      broadcastState();
      break;
    case 'set_tick':
      overlayState.tickOn = !!payload.tickOn;
      broadcastState();
      break;
    case 'set_panel_opacity':
      overlayState.panelOpacity = Math.max(0, Math.min(100, parseInt(payload.panelOpacity) || 85));
      broadcastState();
      break;

    // ── Task actions ──
    case 'add_tasks': {
      const items = payload.items || [];
      const user = payload.user || 'Ketly';
      const platform = payload.platform || 'local';
      items.forEach(text => {
        overlayState.tasks.push({
          id: taskIdCounter++,
          text,
          done: false,
          user,
          platform,
          doneAt: null,
        });
      });
      broadcastState();
      break;
    }
    case 'complete_task': {
      const task = overlayState.tasks.find(t => t.id === payload.id);
      if (task) {
        task.done = !task.done;
        task.doneAt = task.done ? Date.now() : null;
        broadcastState({ playSound: task.done ? 'complete' : null });
      }
      break;
    }
    case 'done_tasks': {
      const ids = payload.ids || [];
      ids.forEach(id => {
        const task = overlayState.tasks.find(t => t.id === id);
        if (task && !task.done) {
          task.done = true;
          task.doneAt = Date.now();
        }
      });
      broadcastState({ playSound: 'complete' });
      break;
    }
    case 'undone_task': {
      const task = overlayState.tasks.find(t => t.id === payload.id);
      if (task) { task.done = false; task.doneAt = null; }
      broadcastState();
      break;
    }
    case 'remove_tasks': {
      const ids = payload.ids || [];
      overlayState.tasks = overlayState.tasks.filter(t => !ids.includes(t.id));
      broadcastState();
      break;
    }
    case 'clear_done':
      overlayState.tasks = overlayState.tasks.filter(t => !t.done);
      broadcastState();
      break;

    // ── Track / now playing ──
    case 'set_track':
      overlayState.track = { ...overlayState.track, ...payload };
      broadcastState();
      break;
    case 'set_playing':
      overlayState.isPlaying = !!payload.isPlaying;
      broadcastState();
      break;

    default:
      console.log(`Unknown state_update action: ${action}`);
  }
}

function sendToOverlay(data) {
  const payload = JSON.stringify(data);
  overlayClients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

// ═══════════════════════════════════════════
// COMMAND PARSER (chat → overlay state)
// ═══════════════════════════════════════════
const COMMANDS = [
  '!addtask', '!task', '!add', '!done', '!complete', '!undone',
  '!undo', '!remove', '!rm', '!clear', '!tasks', '!list',
  '!np', '!song', '!nowplaying', '!stretch', '!help',
];

function handleChatMessage(platform, username, message) {
  const trimmed = message.trim();

  // Broadcast ALL chat messages to overlay clients (for chat reader)
  sendToOverlay({
    type: 'chat_message',
    platform,
    username,
    message: trimmed,
    timestamp: Date.now(),
  });

  // Track in analytics
  analytics.trackChat(platform, username);

  const cmd = trimmed.split(' ')[0].toLowerCase();
  if (!COMMANDS.includes(cmd)) return;

  analytics.trackCommand();
  state.commandCount++;
  console.log(`💬 [${platform}] ${username}: ${trimmed}`);

  const args = trimmed.substring(cmd.length).trim();

  // Process task commands server-side (mutate overlayState directly)
  if (cmd === '!addtask' || cmd === '!task' || cmd === '!add') {
    if (!args) return;
    const items = args.split(',').map(s => s.trim()).filter(Boolean);
    if (!items.length) return;
    items.forEach(text => {
      overlayState.tasks.push({
        id: taskIdCounter++,
        text,
        done: false,
        user: username,
        platform,
        doneAt: null,
      });
    });
    broadcastState();
  } else if (cmd === '!done' || cmd === '!complete') {
    const ids = args.split(',').map(s => parseInt(s.trim())).filter(Boolean);
    ids.forEach(id => {
      const task = overlayState.tasks.find(t => t.id === id);
      if (task && !task.done) { task.done = true; task.doneAt = Date.now(); }
    });
    if (ids.length) broadcastState({ playSound: 'complete' });
  } else if (cmd === '!undone' || cmd === '!undo') {
    const id = parseInt(args);
    const task = overlayState.tasks.find(t => t.id === id);
    if (task) { task.done = false; task.doneAt = null; broadcastState(); }
  } else if (cmd === '!remove' || cmd === '!rm') {
    const ids = args.split(',').map(s => parseInt(s.trim())).filter(Boolean);
    if (ids.length) {
      overlayState.tasks = overlayState.tasks.filter(t => !ids.includes(t.id));
      broadcastState();
    }
  } else if (cmd === '!clear') {
    overlayState.tasks = overlayState.tasks.filter(t => !t.done);
    broadcastState();
  }

  // Always send the command event too (for command log display)
  sendToOverlay({
    type: 'command',
    platform,
    username,
    raw: trimmed,
    command: cmd,
    args,
    timestamp: Date.now(),
  });
}

// ═══════════════════════════════════════════
// TWITCH ADAPTER
// ═══════════════════════════════════════════
if (C.twitchEnabled) {
  const client = new tmi.Client({
    options: { debug: false },
    identity: C.twitchBotUsername ? {
      username: C.twitchBotUsername,
      password: C.twitchOAuth,
    } : undefined,
    channels: [C.twitchChannel],
  });

  client.connect()
    .then(() => setPlatformStatus('twitch', 'connected', `#${C.twitchChannel}`))
    .catch((err) => setPlatformStatus('twitch', 'error', err.message));

  client.on('message', (channel, tags, message, self) => {
    if (self) return;
    handleChatMessage('twitch', tags['display-name'] || tags.username, message);
  });

  client.on('disconnected', () => setPlatformStatus('twitch', 'disconnected'));
  global._twitchClient = client;
}

// ═══════════════════════════════════════════
// YOUTUBE ADAPTER
// ═══════════════════════════════════════════
if (C.youtubeEnabled && C.youtubeApiKey) {
  let ytPageToken = '';
  let ytInterval = 10000;
  let ytStarted = false;

  async function pollYoutube() {
    try {
      let chatId = C.youtubeLiveChatId;
      if (!chatId) {
        const bRes = await fetch(
          `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&key=${C.youtubeApiKey}`
        );
        const bData = await bRes.json();
        chatId = bData.items?.[0]?.snippet?.liveChatId;
        if (!chatId) {
          if (!ytStarted) setPlatformStatus('youtube', 'waiting', 'No active broadcast found');
          setTimeout(pollYoutube, 30000);
          return;
        }
      }

      const params = new URLSearchParams({
        liveChatId: chatId,
        part: 'snippet,authorDetails',
        maxResults: '200',
        key: C.youtubeApiKey,
      });
      if (ytPageToken) params.set('pageToken', ytPageToken);

      const res = await fetch(`https://www.googleapis.com/youtube/v3/liveChat/messages?${params}`);
      const data = await res.json();

      if (data.error) {
        setPlatformStatus('youtube', 'error', data.error.message);
        setTimeout(pollYoutube, 30000);
        return;
      }

      if (!ytStarted) {
        setPlatformStatus('youtube', 'connected', `chatId: ${chatId.slice(0, 12)}...`);
        ytStarted = true;
      }

      ytPageToken = data.nextPageToken || '';
      ytInterval = data.pollingIntervalMillis || 10000;

      if (data.items) {
        data.items.forEach((item) => {
          const message = item.snippet?.displayMessage || '';
          const username = item.authorDetails?.displayName || 'YouTuber';
          handleChatMessage('youtube', username, message);
        });
      }
    } catch (err) {
      setPlatformStatus('youtube', 'error', err.message);
    }
    setTimeout(pollYoutube, ytInterval);
  }

  setPlatformStatus('youtube', 'starting', 'polling');
  pollYoutube();
}

// ═══════════════════════════════════════════
// KICK ADAPTER
// ═══════════════════════════════════════════
if (C.kickEnabled && C.kickChannelId) {
  const kickWsUrl = 'wss://ws-us2.pusher.com/app/eb1d5f283081a78b932c?protocol=7&client=js&version=7.6.0&flash=false';

  function connectKick() {
    const ws = new WebSocket(kickWsUrl);

    ws.on('open', () => {
      ws.send(JSON.stringify({
        event: 'pusher:subscribe',
        data: { channel: `chatrooms.${C.kickChannelId}.v2` },
      }));
      setPlatformStatus('kick', 'connected', `channel ${C.kickChannelId}`);
    });

    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw);
        if (data.event === 'App\\Events\\ChatMessageEvent') {
          const payload = JSON.parse(data.data);
          handleChatMessage('kick', payload.sender?.username || 'KickUser', payload.content || '');
        }
      } catch (e) {}
    });

    ws.on('close', () => {
      setPlatformStatus('kick', 'reconnecting');
      setTimeout(connectKick, 5000);
    });

    ws.on('error', (err) => setPlatformStatus('kick', 'error', err.message));
  }

  connectKick();
}

// ═══════════════════════════════════════════
// FACEBOOK ADAPTER (Graph API polling)
// ═══════════════════════════════════════════
if (C.facebookEnabled && C.facebookPageToken) {
  let fbAfterCursor = '';
  let fbVideoId = C.facebookLiveVideoId;
  let fbStarted = false;

  async function findActiveFbLive() {
    try {
      const res = await fetch(
        `https://graph.facebook.com/v19.0/me/live_videos?status=LIVE_NOW&access_token=${C.facebookPageToken}`
      );
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        return data.data[0].id;
      }
    } catch (e) {}
    return null;
  }

  async function pollFacebook() {
    try {
      if (!fbVideoId) {
        fbVideoId = await findActiveFbLive();
        if (!fbVideoId) {
          if (!fbStarted) setPlatformStatus('facebook', 'waiting', 'No active live video found');
          setTimeout(pollFacebook, 15000);
          return;
        }
      }

      const params = new URLSearchParams({
        access_token: C.facebookPageToken,
        filter: 'stream',
        order: 'chronological',
        limit: '100',
      });
      if (fbAfterCursor) params.set('after', fbAfterCursor);

      const res = await fetch(
        `https://graph.facebook.com/v19.0/${fbVideoId}/comments?${params}`
      );
      const data = await res.json();

      if (data.error) {
        setPlatformStatus('facebook', 'error', data.error.message);
        if (data.error.code === 100) fbVideoId = '';
        setTimeout(pollFacebook, 15000);
        return;
      }

      if (!fbStarted) {
        setPlatformStatus('facebook', 'connected', `video ${fbVideoId}`);
        fbStarted = true;
      }

      if (data.paging?.cursors?.after) {
        fbAfterCursor = data.paging.cursors.after;
      }

      if (data.data) {
        data.data.forEach((comment) => {
          const message = comment.message || '';
          const username = comment.from?.name || 'FacebookUser';
          handleChatMessage('facebook', username, message);
        });
      }
    } catch (err) {
      setPlatformStatus('facebook', 'error', err.message);
    }

    setTimeout(pollFacebook, 8000);
  }

  setPlatformStatus('facebook', 'starting', 'polling');
  pollFacebook();
}

// ═══════════════════════════════════════════
// INSTAGRAM ADAPTER (via Facebook Graph API)
// ═══════════════════════════════════════════
if (C.instagramEnabled && C.instagramPageToken) {
  let igMediaId = C.instagramLiveMediaId;
  let igAfterCursor = '';
  let igStarted = false;

  async function findActiveIgLive() {
    try {
      const meRes = await fetch(
        `https://graph.facebook.com/v19.0/me?fields=instagram_business_account&access_token=${C.instagramPageToken}`
      );
      const meData = await meRes.json();
      const igUserId = meData.instagram_business_account?.id;
      if (!igUserId) return null;

      const liveRes = await fetch(
        `https://graph.facebook.com/v19.0/${igUserId}/live_media?access_token=${C.instagramPageToken}`
      );
      const liveData = await liveRes.json();
      if (liveData.data && liveData.data.length > 0) {
        return liveData.data[0].id;
      }
    } catch (e) {}
    return null;
  }

  async function pollInstagram() {
    try {
      if (!igMediaId) {
        igMediaId = await findActiveIgLive();
        if (!igMediaId) {
          if (!igStarted) setPlatformStatus('instagram', 'waiting', 'No active IG Live found');
          setTimeout(pollInstagram, 20000);
          return;
        }
      }

      const params = new URLSearchParams({
        access_token: C.instagramPageToken,
        limit: '50',
      });
      if (igAfterCursor) params.set('after', igAfterCursor);

      const res = await fetch(
        `https://graph.facebook.com/v19.0/${igMediaId}/comments?${params}`
      );
      const data = await res.json();

      if (data.error) {
        setPlatformStatus('instagram', 'error', data.error.message);
        if (data.error.code === 100) igMediaId = '';
        setTimeout(pollInstagram, 20000);
        return;
      }

      if (!igStarted) {
        setPlatformStatus('instagram', 'connected', `media ${igMediaId}`);
        igStarted = true;
      }

      if (data.paging?.cursors?.after) {
        igAfterCursor = data.paging.cursors.after;
      }

      if (data.data) {
        data.data.forEach((comment) => {
          const message = comment.text || '';
          const username = comment.username || 'IGUser';
          handleChatMessage('instagram', username, message);
        });
      }
    } catch (err) {
      setPlatformStatus('instagram', 'error', err.message);
    }

    setTimeout(pollInstagram, 10000);
  }

  setPlatformStatus('instagram', 'starting', 'polling');
  pollInstagram();
}

// ═══════════════════════════════════════════
// RTMP RELAY HEALTH CHECK
// ═══════════════════════════════════════════
async function fetchRtmpHealth() {
  try {
    const res = await fetch(C.rtmpStatsUrl);
    const data = await res.json();
    state.lastRtmpHealth = { ...data, checkedAt: Date.now() };
    return state.lastRtmpHealth;
  } catch (e) {
    return { status: 'unreachable', error: e.message, checkedAt: Date.now() };
  }
}

// Parse nginx-rtmp /stat XML for stream metrics
async function fetchRtmpStats() {
  try {
    const res = await fetch('http://rtmp-relay:8080/stat');
    const xml = await res.text();
    await destinations.refresh();
    const publishers = destinations.publishers(parsePublishers(xml));
    names.tick(publishers);
    // Simple XML parsing — extract key metrics
    const extract = (tag) => {
      const m = xml.match(new RegExp(`<${tag}>(.*?)</${tag}>`));
      return m ? m[1] : null;
    };
    const extractAll = (tag) => {
      const matches = [];
      const re = new RegExp(`<${tag}>(.*?)</${tag}>`, 'g');
      let m;
      while ((m = re.exec(xml)) !== null) matches.push(m[1]);
      return matches;
    };

    const bwIn = extract('bw_in');
    const bwOut = extract('bw_out');
    const bytesIn = extract('bytes_in');
    const bytesOut = extract('bytes_out');
    const uptime = extract('uptime');
    const nclients = extractAll('nclients');

    // Check if stream is active (has a publishing client)
    const hasStream = publishers.length > 0;
    const streamName = extract('name');

    // Extract video/audio codec info
    const videoWidth = extract('width');
    const videoHeight = extract('height');
    const videoCodec = extract('codec');
    const audioCodec = extract('acodec');

    state.lastRtmpStats = {
      live: hasStream,
      streamName,
      bwIn: bwIn ? parseInt(bwIn) : 0,        // bits/sec inbound
      bwOut: bwOut ? parseInt(bwOut) : 0,       // bits/sec outbound
      bytesIn: bytesIn ? parseInt(bytesIn) : 0,
      bytesOut: bytesOut ? parseInt(bytesOut) : 0,
      uptime: uptime ? parseInt(uptime) : 0,
      clients: nclients.map(n => parseInt(n)),
      video: videoWidth && videoHeight ? `${videoWidth}x${videoHeight}` : null,
      videoCodec,
      audioCodec,
      destinations: destinations.sending(),
      checkedAt: Date.now(),
    };
    return state.lastRtmpStats;
  } catch (e) {
    return { live: false, error: e.message, checkedAt: Date.now() };
  }
}

// Poll RTMP stats every 10 seconds
state.lastRtmpStats = null;
setInterval(async () => {
  await fetchRtmpStats();
  await discord.tick(state.lastRtmpStats);
}, 10000);
fetchRtmpStats();

setInterval(async () => {
  const health = await fetchRtmpHealth();
  sendToOverlay({ type: 'relay_status', ...health });
}, 30000);

// ═══════════════════════════════════════════
// STREAM RECORDER (ffmpeg)
// ═══════════════════════════════════════════
const RECORDINGS_DIR = process.env.RECORDINGS_DIR || '/recordings';
const MAX_RECORDING_AGE_DAYS = parseInt(process.env.MAX_RECORDING_AGE_DAYS || '7');

const recorder = {
  process: null,
  recording: false,
  startedAt: null,
  currentFile: null,
  error: null,

  start() {
    if (this.recording) return { ok: false, error: 'Already recording' };

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `stream-${timestamp}.mp4`;
    const filepath = path.join(RECORDINGS_DIR, filename);

    try {
      // -c copy = no transcoding (fast, low CPU)
      // -movflags +faststart = web-playable MP4
      // -f segment + segment_time = hourly segments for crash safety
      const segmentPath = path.join(RECORDINGS_DIR, `stream-${timestamp}-%03d.mp4`);
      this.process = spawn('ffmpeg', [
        '-i', destinations.recordFrom(),
        '-c', 'copy',
        '-movflags', '+faststart',
        '-f', 'segment',
        '-segment_time', '3600',
        '-reset_timestamps', '1',
        '-strftime', '0',
        segmentPath,
      ], { stdio: ['pipe', 'pipe', 'pipe'] });

      this.recording = true;
      this.startedAt = Date.now();
      this.currentFile = segmentPath;
      this.error = null;

      this.process.stderr.on('data', (data) => {
        const line = data.toString().trim();
        if (line.includes('Error') || line.includes('error')) {
          console.error(`[Recorder] ${line}`);
          this.error = line;
        }
      });

      this.process.on('close', (code) => {
        console.log(`[Recorder] ffmpeg exited with code ${code}`);
        this.recording = false;
        this.process = null;
        broadcastRecordingState();
      });

      this.process.on('error', (err) => {
        console.error(`[Recorder] Failed to start ffmpeg:`, err.message);
        this.recording = false;
        this.error = err.message;
        this.process = null;
        broadcastRecordingState();
      });

      console.log(`[Recorder] Started: ${segmentPath}`);
      broadcastRecordingState();
      return { ok: true, file: segmentPath };
    } catch (err) {
      this.error = err.message;
      return { ok: false, error: err.message };
    }
  },

  stop() {
    if (!this.recording || !this.process) return { ok: false, error: 'Not recording' };

    this.process.stdin.write('q'); // Graceful ffmpeg quit
    setTimeout(() => {
      if (this.process) {
        this.process.kill('SIGTERM');
      }
    }, 3000); // Force kill after 3s if still running

    return { ok: true, duration: Date.now() - this.startedAt };
  },

  status() {
    return {
      recording: this.recording,
      startedAt: this.startedAt,
      duration: this.recording ? Date.now() - this.startedAt : null,
      currentFile: this.currentFile,
      error: this.error,
    };
  },

  listRecordings() {
    try {
      const files = fs.readdirSync(RECORDINGS_DIR)
        .filter(f => f.endsWith('.mp4'))
        .map(f => {
          const stats = fs.statSync(path.join(RECORDINGS_DIR, f));
          return { name: f, size: stats.size, created: stats.mtime };
        })
        .sort((a, b) => b.created - a.created);
      return files;
    } catch { return []; }
  },

  cleanup() {
    const cutoff = Date.now() - MAX_RECORDING_AGE_DAYS * 86400000;
    let removed = 0;
    try {
      const files = fs.readdirSync(RECORDINGS_DIR).filter(f => f.endsWith('.mp4'));
      files.forEach(f => {
        const fp = path.join(RECORDINGS_DIR, f);
        const stats = fs.statSync(fp);
        if (stats.mtime.getTime() < cutoff) {
          fs.unlinkSync(fp);
          removed++;
          console.log(`[Recorder] Cleaned up old recording: ${f}`);
        }
      });
    } catch {}
    return removed;
  },
};

function broadcastRecordingState() {
  sendToOverlay({ type: 'recording_status', ...recorder.status() });
}

// Cleanup old recordings daily
setInterval(() => recorder.cleanup(), 86400000);
recorder.cleanup(); // Run once at startup

// ═══════════════════════════════════════════
// STREAM SCHEDULER
// ═══════════════════════════════════════════
const SCHEDULE_FILE = path.join(ANALYTICS_DIR, 'schedule.json');

const scheduler = {
  events: [],       // [{ id, title, startTime, endTime, platforms, recurring, status, playbackFile }]
  _cronJobs: {},    // id -> cron.ScheduledTask

  load() {
    try {
      if (fs.existsSync(SCHEDULE_FILE)) {
        const data = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'));
        this.events = data.events || [];
        console.log(`[Scheduler] Loaded ${this.events.length} events`);
        // Re-arm crons for upcoming events
        this.events.filter(e => e.status === 'scheduled').forEach(e => this._armCron(e));
      }
    } catch (e) { console.error('[Scheduler] Load error:', e.message); }
  },

  save() {
    try {
      fs.writeFileSync(SCHEDULE_FILE, JSON.stringify({ events: this.events }, null, 2));
    } catch (e) { console.error('[Scheduler] Save error:', e.message); }
  },

  addEvent({ title, startTime, endTime, platforms, recurring, playbackFile }) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const event = {
      id,
      title: title || 'Untitled Stream',
      startTime: new Date(startTime).getTime(),
      endTime: endTime ? new Date(endTime).getTime() : null,
      platforms: platforms || ['twitch', 'youtube'],
      recurring: recurring || null,  // null | 'daily' | 'weekly' | 'monthly'
      playbackFile: playbackFile || null, // For pre-recorded playback
      status: 'scheduled',           // scheduled | countdown | live | completed | cancelled
      createdAt: Date.now(),
    };

    // Conflict check
    const conflict = this.events.find(e =>
      e.status === 'scheduled' &&
      e.startTime < (event.endTime || event.startTime + 3600000) &&
      (e.endTime || e.startTime + 3600000) > event.startTime
    );
    if (conflict) {
      return { ok: false, error: `Conflicts with "${conflict.title}" at ${new Date(conflict.startTime).toISOString()}` };
    }

    this.events.push(event);
    this._armCron(event);
    this.save();
    console.log(`[Scheduler] Event added: "${event.title}" at ${new Date(event.startTime).toLocaleString()}`);
    return { ok: true, event };
  },

  removeEvent(id) {
    const idx = this.events.findIndex(e => e.id === id);
    if (idx === -1) return { ok: false, error: 'Event not found' };
    const event = this.events[idx];
    if (this._cronJobs[id]) {
      this._cronJobs[id].stop();
      delete this._cronJobs[id];
    }
    event.status = 'cancelled';
    this.save();
    return { ok: true };
  },

  getUpcoming() {
    const now = Date.now();
    return this.events
      .filter(e => e.status === 'scheduled' && e.startTime > now)
      .sort((a, b) => a.startTime - b.startTime);
  },

  getNext() {
    const upcoming = this.getUpcoming();
    return upcoming[0] || null;
  },

  getAll() {
    return this.events.sort((a, b) => b.startTime - a.startTime);
  },

  _armCron(event) {
    const now = Date.now();
    if (event.startTime <= now) return; // Past event

    // Countdown: 15 min before start
    const countdownTime = event.startTime - 15 * 60000;
    if (countdownTime > now) {
      const countdownDate = new Date(countdownTime);
      const cronExpr = `${countdownDate.getMinutes()} ${countdownDate.getHours()} ${countdownDate.getDate()} ${countdownDate.getMonth() + 1} *`;
      try {
        const job = cron.schedule(cronExpr, () => {
          this._startCountdown(event);
        }, { scheduled: true, timezone: 'America/New_York' });
        // Store with a countdown prefix
        this._cronJobs[`countdown_${event.id}`] = job;
      } catch (e) { console.error(`[Scheduler] Cron error (countdown):`, e.message); }
    }

    // Stream start
    const startDate = new Date(event.startTime);
    const startCronExpr = `${startDate.getMinutes()} ${startDate.getHours()} ${startDate.getDate()} ${startDate.getMonth() + 1} *`;
    try {
      const job = cron.schedule(startCronExpr, () => {
        this._triggerStart(event);
      }, { scheduled: true, timezone: 'America/New_York' });
      this._cronJobs[event.id] = job;
    } catch (e) { console.error(`[Scheduler] Cron error (start):`, e.message); }

    // Auto-end if endTime specified
    if (event.endTime && event.endTime > now) {
      const endDate = new Date(event.endTime);
      const endCronExpr = `${endDate.getMinutes()} ${endDate.getHours()} ${endDate.getDate()} ${endDate.getMonth() + 1} *`;
      try {
        const job = cron.schedule(endCronExpr, () => {
          this._triggerEnd(event);
        }, { scheduled: true, timezone: 'America/New_York' });
        this._cronJobs[`end_${event.id}`] = job;
      } catch (e) { console.error(`[Scheduler] Cron error (end):`, e.message); }
    }

    // Handle recurring — schedule next occurrence after this one fires
    if (event.recurring) {
      this._cronJobs[`recur_${event.id}`] = { stop: () => {} }; // Placeholder
    }
  },

  _startCountdown(event) {
    event.status = 'countdown';
    this.save();
    console.log(`[Scheduler] Countdown started for "${event.title}" — 15 min to go`);
    // Broadcast countdown to overlay
    sendToOverlay({
      type: 'countdown_start',
      title: event.title,
      startTime: event.startTime,
      platforms: event.platforms,
    });
    // Tick every second
    const tickInterval = setInterval(() => {
      const remaining = event.startTime - Date.now();
      if (remaining <= 0) {
        clearInterval(tickInterval);
        return;
      }
      sendToOverlay({
        type: 'countdown_tick',
        remaining,
        title: event.title,
      });
    }, 1000);
    // Auto-stop ticker at start time
    setTimeout(() => clearInterval(tickInterval), event.startTime - Date.now() + 1000);
  },

  _triggerStart(event) {
    event.status = 'live';
    this.save();
    console.log(`[Scheduler] Stream started: "${event.title}"`);

    // Dismiss countdown
    sendToOverlay({ type: 'countdown_end' });

    // If pre-recorded playback, start it
    if (event.playbackFile) {
      playback.start(event.playbackFile);
    }

    // Auto-start recording
    if (!recorder.recording) {
      recorder.start();
    }

    // Auto-start analytics session
    if (!analytics.currentSession) {
      analytics.startSession(event.title);
    }

    // Handle recurring — queue next instance
    if (event.recurring) {
      this._scheduleRecurrence(event);
    }
  },

  _triggerEnd(event) {
    event.status = 'completed';
    this.save();
    console.log(`[Scheduler] Stream ended: "${event.title}"`);

    // Stop playback if running
    if (playback.playing) {
      playback.stop();
    }

    // Stop recording
    if (recorder.recording) {
      recorder.stop();
    }

    // End analytics session
    if (analytics.currentSession) {
      analytics.endSession();
    }
  },

  _scheduleRecurrence(event) {
    let nextStart;
    const ms = {
      daily: 86400000,
      weekly: 7 * 86400000,
      monthly: 30 * 86400000,
    };
    const offset = ms[event.recurring];
    if (!offset) return;

    nextStart = event.startTime + offset;
    const nextEnd = event.endTime ? event.endTime + offset : null;

    this.addEvent({
      title: event.title,
      startTime: new Date(nextStart).toISOString(),
      endTime: nextEnd ? new Date(nextEnd).toISOString() : null,
      platforms: event.platforms,
      recurring: event.recurring,
      playbackFile: event.playbackFile,
    });
  },
};

scheduler.load();

const discord = createDiscord(process.env, names, { getEvents: () => scheduler.events });

// Check every minute for events that should have triggered (in case cron missed)
setInterval(() => {
  const now = Date.now();
  scheduler.events
    .filter(e => e.status === 'scheduled' && e.startTime <= now && e.startTime > now - 120000)
    .forEach(e => scheduler._triggerStart(e));
}, 60000);

// ═══════════════════════════════════════════
// PRE-RECORDED PLAYBACK ENGINE
// ═══════════════════════════════════════════
const playback = {
  process: null,
  playing: false,
  startedAt: null,
  currentFile: null,
  playlist: [],
  playlistIndex: 0,
  loop: false,
  shuffle: false,
  error: null,

  start(fileOrPlaylist, options = {}) {
    if (this.playing) return { ok: false, error: 'Already playing' };

    this.loop = options.loop || false;
    this.shuffle = options.shuffle || false;

    // Build playlist
    if (Array.isArray(fileOrPlaylist)) {
      this.playlist = fileOrPlaylist;
    } else if (fileOrPlaylist) {
      this.playlist = [fileOrPlaylist];
    } else {
      // Default: all recordings
      try {
        this.playlist = fs.readdirSync(RECORDINGS_DIR)
          .filter(f => f.endsWith('.mp4'))
          .sort()
          .map(f => path.join(RECORDINGS_DIR, f));
      } catch { return { ok: false, error: 'No recordings found' }; }
    }

    if (this.playlist.length === 0) return { ok: false, error: 'Empty playlist' };

    if (this.shuffle) {
      for (let i = this.playlist.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.playlist[i], this.playlist[j]] = [this.playlist[j], this.playlist[i]];
      }
    }

    this.playlistIndex = 0;
    this._playFile(this.playlist[0]);
    return { ok: true, file: this.playlist[0], playlistLength: this.playlist.length };
  },

  _playFile(filepath) {
    // Resolve relative paths to recordings dir
    if (!path.isAbsolute(filepath)) {
      filepath = path.join(RECORDINGS_DIR, filepath);
    }

    if (!fs.existsSync(filepath)) {
      this.error = `File not found: ${filepath}`;
      console.error(`[Playback] ${this.error}`);
      return;
    }

    this.currentFile = filepath;
    this.startedAt = Date.now();
    this.playing = true;
    this.error = null;

    // ffmpeg: read file, push to RTMP relay
    this.process = spawn('ffmpeg', [
      '-re',                    // Read at native frame rate (simulate live)
      '-i', filepath,
      '-c', 'copy',            // No transcoding
      '-f', 'flv',
      destinations.publishTo(),
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    this.process.stderr.on('data', (data) => {
      const line = data.toString().trim();
      if (line.includes('Error') || line.includes('error')) {
        this.error = line;
      }
    });

    this.process.on('close', (code) => {
      console.log(`[Playback] File finished: ${path.basename(filepath)} (exit ${code})`);
      this.playing = false;
      this.process = null;

      // Next in playlist?
      if (this.playlistIndex < this.playlist.length - 1) {
        this.playlistIndex++;
        this._playFile(this.playlist[this.playlistIndex]);
      } else if (this.loop && this.playlist.length > 0) {
        // Loop back to start
        if (this.shuffle) {
          for (let i = this.playlist.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [this.playlist[i], this.playlist[j]] = [this.playlist[j], this.playlist[i]];
          }
        }
        this.playlistIndex = 0;
        this._playFile(this.playlist[0]);
      } else {
        this._broadcastStatus();
      }
    });

    this.process.on('error', (err) => {
      this.error = err.message;
      this.playing = false;
      this.process = null;
    });

    console.log(`[Playback] Playing: ${path.basename(filepath)} (${this.playlistIndex + 1}/${this.playlist.length})`);
    this._broadcastStatus();
  },

  stop() {
    if (!this.playing || !this.process) return { ok: false, error: 'Not playing' };
    this.loop = false; // Prevent restart on close
    this.playlist = []; // Clear playlist
    this.process.kill('SIGTERM');
    return { ok: true };
  },

  status() {
    return {
      playing: this.playing,
      currentFile: this.currentFile ? path.basename(this.currentFile) : null,
      startedAt: this.startedAt,
      duration: this.playing ? Date.now() - this.startedAt : null,
      playlist: this.playlist.map(f => path.basename(f)),
      playlistIndex: this.playlistIndex,
      loop: this.loop,
      shuffle: this.shuffle,
      error: this.error,
    };
  },

  _broadcastStatus() {
    sendToOverlay({ type: 'playback_status', ...this.status() });
  },
};

// ═══════════════════════════════════════════
// BROWSER STUDIO (WebRTC → RTMP)
// ═══════════════════════════════════════════
const studio = {
  ffmpeg: null,
  streaming: false,
  startedAt: null,
  error: null,
  rooms: {},       // roomId -> { host, guests: [{ id, ws }], layout }

  startStream() {
    if (this.streaming) return { ok: false, error: 'Already streaming' };

    // ffmpeg reads WebM from stdin, outputs to RTMP
    this.ffmpeg = spawn('ffmpeg', [
      '-i', 'pipe:0',          // Read from stdin
      '-c:v', 'libx264',       // Re-encode to H.264 for RTMP
      '-preset', 'veryfast',   // Fast encoding for real-time
      '-tune', 'zerolatency',  // Minimize latency
      '-b:v', '2500k',         // 2.5 Mbps video bitrate
      '-maxrate', '2500k',
      '-bufsize', '5000k',
      '-pix_fmt', 'yuv420p',
      '-g', '60',              // Keyframe every 2s at 30fps
      '-c:a', 'aac',           // AAC audio for RTMP
      '-b:a', '128k',
      '-ar', '44100',
      '-f', 'flv',
      destinations.publishTo(),
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    this.streaming = true;
    this.startedAt = Date.now();
    this.error = null;

    this.ffmpeg.stderr.on('data', (data) => {
      const line = data.toString().trim();
      if (line.includes('Error') || line.includes('error')) {
        this.error = line;
      }
    });

    this.ffmpeg.on('close', (code) => {
      console.log(`[Studio] ffmpeg exited (${code})`);
      this.streaming = false;
      this.ffmpeg = null;
    });

    this.ffmpeg.on('error', (err) => {
      console.error(`[Studio] ffmpeg error:`, err.message);
      this.streaming = false;
      this.error = err.message;
      this.ffmpeg = null;
    });

    console.log('[Studio] Stream started (browser → RTMP)');
    return { ok: true };
  },

  stopStream() {
    if (!this.streaming || !this.ffmpeg) return { ok: false, error: 'Not streaming' };
    try {
      this.ffmpeg.stdin.end();
      setTimeout(() => { if (this.ffmpeg) this.ffmpeg.kill('SIGTERM'); }, 3000);
    } catch {}
    this.streaming = false;
    console.log('[Studio] Stream stopped');
    return { ok: true };
  },

  writeChunk(data) {
    if (!this.streaming || !this.ffmpeg || !this.ffmpeg.stdin.writable) return false;
    try {
      this.ffmpeg.stdin.write(Buffer.from(data));
      return true;
    } catch { return false; }
  },

  status() {
    return {
      streaming: this.streaming,
      startedAt: this.startedAt,
      duration: this.streaming ? Date.now() - this.startedAt : null,
      error: this.error,
    };
  },

  // ── Room management for guest invites ──
  createRoom(hostWs) {
    const roomId = crypto.randomBytes(12).toString('hex'); // The invite link is a guest's only credential
    this.rooms[roomId] = {
      host: hostWs,
      guests: [],
      layout: 'side-by-side', // side-by-side | pip | grid | spotlight
      maxGuests: 3,
    };
    console.log(`[Studio] Room created: ${roomId}`);
    return roomId;
  },

  joinRoom(roomId, guestWs) {
    const room = this.rooms[roomId];
    if (!room) return { ok: false, error: 'Room not found' };
    if (room.guests.length >= room.maxGuests) return { ok: false, error: 'Room full' };
    const guestId = Math.random().toString(36).slice(2, 8);
    room.guests.push({ id: guestId, ws: guestWs });
    // Notify host
    if (room.host && room.host.readyState === WebSocket.OPEN) {
      room.host.send(JSON.stringify({ type: 'guest_joined', guestId, roomId }));
    }
    console.log(`[Studio] Guest ${guestId} joined room ${roomId}`);
    return { ok: true, guestId };
  },

  leaveRoom(roomId, guestId) {
    const room = this.rooms[roomId];
    if (!room) return;
    room.guests = room.guests.filter(g => g.id !== guestId);
    if (room.host && room.host.readyState === WebSocket.OPEN) {
      room.host.send(JSON.stringify({ type: 'guest_left', guestId, roomId }));
    }
    if (room.guests.length === 0 && !room.host) {
      delete this.rooms[roomId];
    }
  },

  // Relay WebRTC signaling between host and guest
  relaySignal(roomId, fromId, toId, signal) {
    const room = this.rooms[roomId];
    if (!room) return;
    let target;
    if (toId === 'host') {
      target = room.host;
    } else {
      target = room.guests.find(g => g.id === toId)?.ws;
    }
    if (target && target.readyState === WebSocket.OPEN) {
      target.send(JSON.stringify({ type: 'signal', fromId, signal }));
    }
  },
};

// Studio WebSocket — separate from overlay WS, handles binary media data
const studioWss = new WebSocket.Server({ noServer: true });

studioWss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const authed = access.isAuthed(req);
  // Only a signed-in user can host. Everyone else is a guest.
  const role = authed ? (url.searchParams.get('role') || 'host') : 'guest';
  const roomId = url.searchParams.get('room') || null;

  let currentRoom = null;
  let guestId = null;

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      // Binary = media chunk from browser MediaRecorder
      if (authed) studio.writeChunk(data);
      return;
    }

    // Text = control messages
    try {
      const msg = JSON.parse(data.toString());

      // Guests can only join a room and signal inside the room they joined
      if (!authed) {
        if (msg.type === 'signal') {
          if (!guestId) return;
          msg.roomId = currentRoom;
        } else if (msg.type !== 'join_room' || guestId) return;
      }

      if (msg.type === 'start_stream') {
        const result = studio.startStream();
        ws.send(JSON.stringify({ type: 'stream_started', ...result }));
      }
      else if (msg.type === 'stop_stream') {
        const result = studio.stopStream();
        ws.send(JSON.stringify({ type: 'stream_stopped', ...result }));
      }
      else if (msg.type === 'create_room') {
        currentRoom = studio.createRoom(ws);
        ws.send(JSON.stringify({ type: 'room_created', roomId: currentRoom }));
      }
      else if (msg.type === 'join_room') {
        const result = studio.joinRoom(msg.roomId, ws);
        if (result.ok) {
          currentRoom = msg.roomId;
          guestId = result.guestId;
        }
        ws.send(JSON.stringify({ type: 'room_joined', ...result, roomId: msg.roomId }));
      }
      else if (msg.type === 'signal') {
        studio.relaySignal(msg.roomId || currentRoom, guestId || 'host', msg.toId, msg.signal);
      }
      else if (msg.type === 'set_layout') {
        const room = studio.rooms[currentRoom];
        if (room) {
          room.layout = msg.layout;
          // Broadcast to all in room
          [room.host, ...room.guests.map(g => g.ws)].forEach(client => {
            if (client && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: 'layout_changed', layout: msg.layout }));
            }
          });
        }
      }
      else if (msg.type === 'kick_guest') {
        const room = studio.rooms[currentRoom];
        if (room) {
          const guest = room.guests.find(g => g.id === msg.guestId);
          if (guest && guest.ws.readyState === WebSocket.OPEN) {
            guest.ws.send(JSON.stringify({ type: 'kicked' }));
            guest.ws.close();
          }
          studio.leaveRoom(currentRoom, msg.guestId);
        }
      }
      else if (msg.type === 'mute_guest') {
        const room = studio.rooms[currentRoom];
        if (room) {
          const guest = room.guests.find(g => g.id === msg.guestId);
          if (guest && guest.ws.readyState === WebSocket.OPEN) {
            guest.ws.send(JSON.stringify({ type: 'muted', muted: msg.muted }));
          }
        }
      }
    } catch {}
  });

  ws.on('close', () => {
    if (currentRoom && guestId) {
      studio.leaveRoom(currentRoom, guestId);
    } else if (currentRoom && studio.rooms[currentRoom]) {
      // Host disconnected — notify guests
      const room = studio.rooms[currentRoom];
      room.guests.forEach(g => {
        if (g.ws.readyState === WebSocket.OPEN) {
          g.ws.send(JSON.stringify({ type: 'host_disconnected' }));
        }
      });
      delete studio.rooms[currentRoom];
    }
    // Stop stream if host disconnects
    if (role === 'host' && studio.streaming) {
      studio.stopStream();
    }
  });
});

// ═══════════════════════════════════════════
// REST API (status + control)
// ═══════════════════════════════════════════
const apiServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (access.handleRoute(req, res)) return;

  // GET /health — open, for the Docker health check
  const authed = access.isAuthed(req);
  const isPublic = req.method === 'GET' && req.url === '/health';
  if (!authed && !isPublic) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: 'Sign in required' }));
    return;
  }

  // /dashboard/discord — announcement status, what you're streaming, test message
  if (discord.handleRoute(req, res)) return;

  // /dashboard/names — the names you stream under, and which one is active
  if (names.handleRoute(req, res)) return;

  // /dashboard/destinations — platforms and stream keys for each name
  if (destinations.handleRoute(req, res)) return;

  // GET /status — full bridge status
  if (req.url === '/status' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({
      status: 'running',
      uptime: Date.now() - state.startTime,
      commandsProcessed: state.commandCount,
      connectedOverlays: overlayClients.size,
      platforms: state.platforms,
      overlayState,
      rtmpRelay: state.lastRtmpHealth,
    }, null, 2));
    return;
  }

  // GET /health — simple health check
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({ status: 'ok', service: 'chat-bot-bridge' }));
    return;
  }

  // POST /command — inject a command from any source
  if (req.url === '/command' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { platform, username, message } = JSON.parse(body);
        handleChatMessage(platform || 'api', username || 'API', message || '');
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
    return;
  }

  // GET /stats — RTMP stream stats
  if (req.url === '/stats' && req.method === 'GET') {
    const stats = state.lastRtmpStats || await fetchRtmpStats();
    res.writeHead(200);
    res.end(JSON.stringify(stats));
    return;
  }

  // POST /recording/start — start recording the stream
  if (req.url === '/recording/start' && req.method === 'POST') {
    const result = recorder.start();
    res.writeHead(result.ok ? 200 : 400);
    res.end(JSON.stringify(result));
    return;
  }

  // POST /recording/stop — stop recording
  if (req.url === '/recording/stop' && req.method === 'POST') {
    const result = recorder.stop();
    res.writeHead(result.ok ? 200 : 400);
    res.end(JSON.stringify(result));
    return;
  }

  // GET /recording/status — recording state
  if (req.url === '/recording/status' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify(recorder.status()));
    return;
  }

  // GET /recordings — list saved recordings
  if (req.url === '/recordings' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({ recordings: recorder.listRecordings() }));
    return;
  }

  // ── Analytics endpoints ──

  // GET /analytics/current — live session stats
  if (req.url === '/analytics/current' && req.method === 'GET') {
    const stats = analytics.getCurrentStats();
    res.writeHead(200);
    res.end(JSON.stringify(stats || { active: false }));
    return;
  }

  // GET /analytics/sessions — session history
  if (req.url === '/analytics/sessions' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({ sessions: analytics.getSessionHistory() }));
    return;
  }

  // POST /analytics/session/start — manually start a session
  if (req.url === '/analytics/session/start' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { title } = JSON.parse(body || '{}');
        const session = analytics.startSession(title);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, sessionId: session.id, title: session.title }));
      } catch (e) {
        const session = analytics.startSession();
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, sessionId: session.id, title: session.title }));
      }
    });
    return;
  }

  // POST /analytics/session/end — manually end the current session
  if (req.url === '/analytics/session/end' && req.method === 'POST') {
    const session = analytics.endSession();
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, ended: !!session }));
    return;
  }

  // GET /analytics/export/:sessionId — export full session data as JSON
  if (req.url.startsWith('/analytics/export/') && req.method === 'GET') {
    const sessionId = req.url.split('/analytics/export/')[1];
    const data = analytics.exportSession(sessionId);
    if (data) {
      res.writeHead(200);
      res.end(JSON.stringify(data, null, 2));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Session not found' }));
    }
    return;
  }

  // ── Schedule endpoints ──

  // GET /schedule — all events
  if (req.url === '/schedule' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({ events: scheduler.getAll() }));
    return;
  }

  // GET /schedule/upcoming — future events only
  if (req.url === '/schedule/upcoming' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({ events: scheduler.getUpcoming() }));
    return;
  }

  // GET /schedule/next — next upcoming event
  if (req.url === '/schedule/next' && req.method === 'GET') {
    const next = scheduler.getNext();
    res.writeHead(200);
    res.end(JSON.stringify(next || { none: true }));
    return;
  }

  // POST /schedule — add new event
  if (req.url === '/schedule' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const result = scheduler.addEvent(data);
        res.writeHead(result.ok ? 200 : 400);
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
    return;
  }

  // DELETE /schedule/:id — cancel event
  if (req.url.startsWith('/schedule/') && req.method === 'DELETE') {
    const id = req.url.split('/schedule/')[1];
    const result = scheduler.removeEvent(id);
    res.writeHead(result.ok ? 200 : 404);
    res.end(JSON.stringify(result));
    return;
  }

  // ── Playback endpoints ──

  // POST /playback/start — start pre-recorded playback
  if (req.url === '/playback/start' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { file, files, loop, shuffle } = JSON.parse(body || '{}');
        const result = playback.start(files || file || null, { loop, shuffle });
        res.writeHead(result.ok ? 200 : 400);
        res.end(JSON.stringify(result));
      } catch (e) {
        // Start with all recordings
        const result = playback.start(null, {});
        res.writeHead(result.ok ? 200 : 400);
        res.end(JSON.stringify(result));
      }
    });
    return;
  }

  // POST /playback/stop — stop playback
  if (req.url === '/playback/stop' && req.method === 'POST') {
    const result = playback.stop();
    res.writeHead(result.ok ? 200 : 400);
    res.end(JSON.stringify(result));
    return;
  }

  // GET /playback/status — playback state
  if (req.url === '/playback/status' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify(playback.status()));
    return;
  }

  // ── Studio endpoints ──

  // GET /studio/status — studio streaming state
  if (req.url === '/studio/status' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({
      ...studio.status(),
      rooms: Object.entries(studio.rooms).map(([id, r]) => ({
        id, guests: r.guests.length, layout: r.layout,
      })),
    }));
    return;
  }

  // GET /health/full — comprehensive health check for monitoring
  if (req.url === '/health/full' && req.method === 'GET') {
    const rtmpStats = state.lastRtmpStats || {};
    const platformEntries = Object.entries(state.platforms);
    const connectedPlatforms = platformEntries.filter(([,p]) => p.status === 'connected' || p.status === 'polling');
    const uptime = Date.now() - state.startTime;

    res.writeHead(200);
    res.end(JSON.stringify({
      status: 'healthy',
      version: '3.0',
      uptime,
      uptimeHuman: `${Math.floor(uptime / 3600000)}h ${Math.floor((uptime % 3600000) / 60000)}m`,
      services: {
        chatBridge: { status: 'running', wsConnections: overlayClients.size, commandsProcessed: state.commandCount },
        rtmpRelay: { status: rtmpStats.live ? 'streaming' : 'idle', ...rtmpStats },
        recording: recorder.status(),
        playback: playback.status(),
        studio: studio.status(),
        analytics: { activeSession: !!analytics.currentSession, historicalSessions: analytics.sessions.length },
        scheduler: { upcomingEvents: scheduler.getUpcoming().length, totalEvents: scheduler.events.length },
      },
      platforms: {
        total: platformEntries.length,
        connected: connectedPlatforms.length,
        details: state.platforms,
      },
      checkedAt: Date.now(),
    }, null, 2));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

// Handle WebSocket upgrade for studio connections on the API server
apiServer.on('upgrade', (req, socket, head) => {
  // Studio guests join with an invite link, so /studio checks access per message
  if (!access.isAuthed(req) && !/^\/studio(\?|$)/.test(req.url || '')) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  if (req.url && req.url.startsWith('/studio')) {
    studioWss.handleUpgrade(req, socket, head, (ws) => {
      studioWss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

apiServer.listen(C.apiPort);

// ═══════════════════════════════════════════
// CHAT RESPONSE BROADCAST
// ═══════════════════════════════════════════
function broadcastToChat(platform, message) {
  if (platform === 'twitch' && global._twitchClient && C.twitchChannel) {
    global._twitchClient.say(C.twitchChannel, message).catch(() => {});
  }
}

// ═══════════════════════════════════════════
// STARTUP BANNER
// ═══════════════════════════════════════════
console.log('');
console.log('═══════════════════════════════════════════');
console.log('  🎮 Stream Chat Bot Bridge v3');
console.log('═══════════════════════════════════════════');
console.log(`  WebSocket:  ws://localhost:${C.wsPort}`);
console.log(`  REST API:   http://localhost:${C.apiPort}`);
console.log(`  RTMP stats: ${C.rtmpStatsUrl}`);
console.log('');
console.log('  State sync: ENABLED (server-side timer)');
console.log('  Analytics:  ENABLED (auto-detect stream)');
console.log(`  Scheduler:  ${scheduler.getUpcoming().length} upcoming events`);
console.log(`  Discord:    ${discord.summary}`);
console.log(`  Tasks:      ${overlayState.tasks.length} loaded`);
console.log(`  Timer:      ${overlayState.timer.preset} preset`);
console.log('');
console.log('  Platforms:');
const platforms = [
  ['twitch', C.twitchEnabled, C.twitchChannel],
  ['youtube', C.youtubeEnabled, 'API polling'],
  ['kick', C.kickEnabled, `ch ${C.kickChannelId}`],
  ['facebook', C.facebookEnabled, 'Graph API'],
  ['instagram', C.instagramEnabled, 'Graph API'],
];
platforms.forEach(([name, enabled, detail]) => {
  console.log(`  ${platformIcon(name)} ${name.padEnd(11)} ${enabled ? '✅ ' + detail : '⬜ disabled'}`);
});
console.log('');
console.log('═══════════════════════════════════════════');
console.log('');
