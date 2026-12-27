const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStreamerNames, parsePublishers } = require('../streamer-names');

const MINUTE = 60_000;
let clock;
let env;
let names;
const start = () => { names = createStreamerNames(env, { now: () => clock }); };
const activeName = () => names.active().entry.name;
const live = (app, forMs = 5000) => { clock += 10_000; names.tick([{ app, forMs }]); };
const offline = (ms = 10_000) => { clock += ms; names.tick([]); };

beforeEach(() => {
  clock = 1_800_000_000_000;
  env = { ANALYTICS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'names-')), TWITCH_ENABLED: 'true', TWITCH_CHANNEL: 'first_name' };
  start();
});
const two = () => names.setList([
  { id: 'a', name: 'First', twitch: 'first_name' },
  { id: 'b', name: 'Second', relayName: 'second-app', twitch: 'second_name' },
]);

test('reads what is publishing, per application', () => {
  const client = (time, extra) => `<client><id>1</id><address>10.0.0.1</address><time>${time}</time>${extra}<active/></client>`;
  const app = (name, inner) => `<application><name>${name}</name><live>${inner}<nclients>2</nclients></live></application>`;
  const stream = (name, inner) => `<stream><name>${name}</name><time>99000</time>${inner}<active/></stream>`;
  const xml = `<rtmp><server>${app('one', stream('x', client(5000, '')))}${app('two',
    stream('y', `${client(5000, '')}${client(42000, '<publishing/>')}<publishing/>`))}</server></rtmp>`;
  assert.deepEqual(parsePublishers(xml), [{ app: 'two', forMs: 42000 }]);
});

test('without a list, uses the settings that were there before', () => {
  assert.equal(activeName(), 'first_name');
  assert.equal(names.active().entry.twitch, 'first_name');
  env.STREAMER_NAME = 'Stage Name';
  start();
  assert.equal(activeName(), 'Stage Name');
});

test('finds the name from the relay application, ignoring case', () => {
  two();
  live('second-app');
  assert.deepEqual([activeName(), names.active().source], ['Second', 'stream']);
  live('FIRST');
  assert.equal(activeName(), 'First');
  live('Second_Name');
  assert.equal(activeName(), 'Second');
});

test('keeps the last name when the stream does not say which it is', () => {
  two();
  live('second-app');
  offline();
  start();
  live('live');
  assert.deepEqual([activeName(), names.active().source], ['Second', 'last']);
});

test('a pick wins, survives a drop and a restart, and ends with the stream', () => {
  two();
  names.pick('b');
  assert.equal(activeName(), 'Second');
  live('first');
  offline(5 * MINUTE);
  start();
  live('first');
  assert.deepEqual([activeName(), names.active().source], ['Second', 'picked']);
  offline(11 * MINUTE);
  live('first');
  assert.deepEqual([activeName(), names.active().source], ['First', 'stream']);
});

test('a pick for one stream does not carry over to another one', () => {
  two();
  live('first');
  names.pick('b');
  offline();
  live('first_name');
  assert.equal(activeName(), 'First');
});

test('stays on one name while two are streaming', () => {
  two();
  live('first');
  clock += 10_000;
  names.tick([{ app: 'second-app', forMs: 90_000 }, { app: 'first', forMs: 15_000 }]);
  assert.equal(activeName(), 'First');
});

test('does not flip or drop a pick while a stream is missing from some checks', () => {
  two();
  live('first', 60_000);
  names.pick('b');
  names.pick('');
  live('second-app', 300_000); // Another worker answered, with a stream that was already running
  assert.equal(activeName(), 'First');
  offline();
  assert.deepEqual([activeName(), names.active().source, names.publisher()], ['First', 'stream', null]);
  names.pick('b');
  offline(50_000);
  live('first', 200_000);
  assert.deepEqual([activeName(), names.active().picked], ['Second', 'b']);
});

test('tells listeners when only the pick or the list changes', () => {
  two();
  const heard = [];
  names.onChange(({ picked }) => heard.push(picked));
  names.pick('a');
  names.pick('');
  names.setList([...names.list(), { name: 'Third' }]);
  assert.deepEqual(heard, ['a', '', '']);
});

test('tells listeners once per change', () => {
  const heard = [];
  names.onChange(({ entry }) => heard.push(entry.name));
  two();
  live('second-app'); live('second-app');
  live('first');
  assert.deepEqual(heard, ['First', 'Second', 'First']);
});

test('accepts pasted addresses and refuses broken entries', () => {
  names.setList([{ name: 'X', twitch: 'https://www.twitch.tv/some_one', youtube: 'youtube.com/@some.one/live', kick: '@some-one', links: 'https://example.com/a, https://example.com/b' }]);
  const { twitch, youtube, kick, links } = names.list()[0];
  assert.deepEqual([twitch, youtube, kick, links.length], ['some_one', '@some.one', 'some-one', 2]);
  names.setList([{ name: 'X', youtube: 'some_one' }]);
  assert.equal(names.list()[0].youtube, '@some_one');
  for (const bad of [[{ name: '' }], [{ name: 'A' }, { name: 'a' }], [{ name: 'A', links: 'javascript:alert(1)' }], [{ name: 'A', twitch: 'a b' }], 'no']) {
    assert.throws(() => names.setList(bad));
  }
  assert.throws(() => names.pick('nobody'));
});
