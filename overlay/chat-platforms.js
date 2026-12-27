// Names, colors and time format shared by every page that shows chat
const CHAT_PLATFORMS = {
  twitch: { name: 'Twitch', color: '#a970ff' },
  youtube: { name: 'YouTube', color: '#ff5c5c' },
  kick: { name: 'Kick', color: '#53fc18' },
  facebook: { name: 'Facebook', color: '#5a9cff' },
  instagram: { name: 'Instagram', color: '#ff6b8b' },
};

function chatPlatform(id) {
  return CHAT_PLATFORMS[id] || { name: id, color: '#94a3b8' };
}

function chatTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
