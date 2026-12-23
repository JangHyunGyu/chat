'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const css = read('css/style.css');

class FakeSocket {
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeSocket.all.push(this); }
  open(message) {
    this.readyState = 1;
    this.onopen();
    if (message) this.onmessage({ data: JSON.stringify(message) });
  }
  drop() { this.readyState = 3; this.onclose({ code: 1006, reason: '' }); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
}
FakeSocket.OPEN = 1;

function load() {
  FakeSocket.all = [];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { style: {}, dataset: {}, textContent: '', value: '', classList: { add() {}, remove() {}, toggle() {} } });
    return elements.get(id);
  };
  const context = {
    WebSocket: FakeSocket, console, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    window: { addEventListener() {} }, navigator: {}, localStorage: { getItem: () => null, setItem() {} },
    document: { addEventListener() {}, getElementById: element, querySelectorAll: () => [] },
  };
  vm.runInNewContext(`${read('js/network.js')}\n${read('js/app.js')}\nglobalThis.out = { NetworkClient, WorkChat, normalizeNickname };`, context);
  return { ...context.out, element };
}

function makeApp() {
  const env = load();
  const calls = [];
  const app = Object.create(env.WorkChat.prototype);
  Object.assign(app, {
    network: new env.NetworkClient('workchat'), lobbyNet: new env.NetworkClient('workchat-lobby'),
    nickname: 'Alice', joinedName: 'Alice', users: [], lobbyUsers: [], typingUsers: {}, reactions: new Map(),
    _previousPlayerIds: new Set(), _lobbyRetryCount: 0, currentRoomId: null, isHost: false,
  });
  for (const name of ['showChatState', 'renderUsers', 'addMessage', 'addLobbyMessage', 'fetchAndRenderRooms', 'startRoomListRefresh',
    'stopRoomListRefresh', 'updateLobbyCount', 'updateRoomInfoPanel', 'showToast', 'showInviteDialog', 'setMobileView']) {
    app[name] = (...args) => calls.push([name, ...args]);
  }
  app.showWelcomeState = () => { app.currentRoomId = null; calls.push(['showWelcomeState']); };
  app.setupNetworkHandlers();
  app.setupLobbyNetworkHandlers();
  return { app, calls, element: env.element };
}
const player = (id, name, isHost = false) => ({ id, name, isHost });

test('late events from a replaced socket never look like a dropped connection', async () => {
  const { NetworkClient } = load();
  const net = new NetworkClient();
  let drops = 0;
  net.on('disconnected', () => drops++);
  const first = net.joinRoom('ws://x', 'a', 'A');
  const second = net.joinRoom('ws://x', 'b', 'A');
  await assert.rejects(first, error => error.superseded === true);
  const [oldSocket, newSocket] = FakeSocket.all;
  assert.equal(oldSocket.closed, true);
  newSocket.open({ type: 'joined', roomId: 'b', playerId: 'P1', players: [] });
  await second;
  oldSocket.drop();
  assert.equal(drops, 0);
  assert.equal(net.connected, true);
  newSocket.drop();
  assert.equal(drops, 1);
  net.disconnect();
});

test('a created private room uses the requested settings and sends the DM invite to its target', async () => {
  const { app, calls } = makeApp();
  const lobbySent = [];
  app.lobbyNet.send = message => lobbySent.push(message);
  const done = app.createRoom('DM: Alice ↔ Bobby', '', '1234', 2, { targetId: 'P9', targetName: 'Bobby' });
  const socket = FakeSocket.all.at(-1);
  socket.open({ type: 'roomCreated', roomId: 'r1', playerId: 'P1', metadata: {}, players: [player('P1', 'Alice', true)] });
  await done;
  assert.equal(app.isPrivateRoom, true);
  assert.equal(app.currentPassword, '1234');
  assert.deepEqual(calls.find(([name]) => name === 'showChatState').slice(1), ['DM: Alice ↔ Bobby', '', true]);
  assert.equal(socket.sent[0].type, 'setMetadata');
  const [invite] = JSON.parse(JSON.stringify(lobbySent));
  assert.deepEqual(invite, { type: 'rtcSignal', targetId: 'P9', signal: { kind: 'roomInvite', roomId: 'r1', roomName: 'DM: Alice ↔ Bobby', password: '1234' } });
  app.network.disconnect();
});

test('an invite is accepted only as a targeted signal from a lobby member', () => {
  const { app, calls } = makeApp();
  const joins = [];
  app.doJoinRoom = (...args) => joins.push(args);
  app.lobbyUsers = [player('P2', 'Bobby')];
  const signal = { kind: 'roomInvite', roomId: 'r1', roomName: 'DM: Bobby ↔ Alice', password: '1234' };
  app.lobbyNet.emit('rtcSignal', { fromId: 'P2', signal });
  assert.deepEqual(joins, [['r1', '1234']]);
  app.lobbyNet.emit('rtcSignal', { fromId: 'P404', signal });
  app.lobbyNet.emit('rtcSignal', { fromId: 'P2', signal: { kind: 'other' } });
  assert.equal(joins.length, 1);
  app.lobbyNet.emit('rtcSignal', { fromId: 'P2', signal: { ...signal, roomName: '회의' } });
  assert.deepEqual(calls.at(-1), ['showInviteDialog', 'Bobby', 'r1', '회의', '1234']);
});

test('a dropped guest rejoins with its password and ignores only its own old session', async () => {
  const { app } = makeApp();
  app.connectToLobbyChat = () => {};
  let join = app.doJoinRoom('r1', '1234');
  FakeSocket.all.at(-1).open({ type: 'joined', roomId: 'r1', playerId: 'P2', players: [player('P1', 'Host', true), player('P2', 'Alice')] });
  await join;
  assert.equal(app.currentPassword, '1234');
  FakeSocket.all.at(-1).drop();
  clearTimeout(app._reconnectTimer);
  assert.equal(app._lastRoomPassword, '1234');

  join = app.doJoinRoom(app._lastRoomId, app._lastRoomPassword, true);
  const socket = FakeSocket.all.at(-1);
  assert.match(socket.url, /password=1234/);
  socket.open({ type: 'joined', roomId: 'r1', playerId: 'P3', players: [player('P1', 'Host', true), player('P2', 'Alice'), player('P3', 'Alice')] });
  await join;
  assert.equal(app.currentRoomId, 'r1');

  join = app.doJoinRoom('r2', null);
  FakeSocket.all.at(-1).open({ type: 'joined', roomId: 'r2', playerId: 'P5', players: [player('P2', 'Alice', true), player('P5', 'Alice')] });
  await join;
  assert.equal(app.currentRoomId, null);
});

test('host state follows the player list from the relay', () => {
  const { app, element } = makeApp();
  app.network.playerId = 'P2';
  app.network.emit('roomState', { players: [player('P1', 'A'), player('P2', 'B', true)], metadata: { password: true } });
  assert.equal(app.isHost, true);
  assert.equal(app.isPrivateRoom, true);
  assert.equal(element('room-lock-icon').textContent, '🔒');
  app.network.emit('playerJoined', { players: [player('P1', 'A', true), player('P2', 'B')] });
  assert.equal(app.isHost, false);
});

test('a dropped lobby connection is retried in the shared lobby', async () => {
  const { app, calls, element } = makeApp();
  const join = app.connectToLobbyChat();
  assert.equal(app.connectToLobbyChat(), join);
  FakeSocket.all.at(-1).open({ type: 'joined', roomId: 'global', playerId: 'P1', players: [player('P1', 'Alice')] });
  await join;
  const sockets = FakeSocket.all.length;
  FakeSocket.all.at(-1).drop();
  assert.equal(app._lobbyRetryCount, 1);
  clearTimeout(app._lobbyRetryTimer);

  const retry = app.connectToLobbyChat(true);
  FakeSocket.all.at(-1).drop();
  await retry;
  assert.equal(FakeSocket.all.length, sockets + 1);
  assert.match(FakeSocket.all.at(-1).url, /action=join&room=global/);
  assert.equal(app._lobbyRetryCount, 2);

  // A refused connection fires error, then close: it must count as one attempt.
  const refused = app.connectToLobbyChat(true);
  FakeSocket.all.at(-1).onerror(new Error('refused'));
  await refused;
  FakeSocket.all.at(-1).drop();
  assert.equal(app._lobbyRetryCount, 3);
  app.clearLobbyRetryTimer();

  element('lobby-msg-input').value = '안녕';
  app.sendLobbyMessage();
  assert.deepEqual(calls.at(-1), ['showToast', '서버 연결이 끊어졌습니다.']);
  assert.equal(element('lobby-msg-input').value, '안녕');
});

test('nicknames match the relay limit', () => {
  const { normalizeNickname } = load();
  assert.equal(normalizeNickname(' 가나다라마바사아자차카타파하갸 '), '가나다라마바사아자차카타');
  const html = read('index.html');
  for (const id of ['setup-name', 'settings-name']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*maxlength="12"`));
  }
});

test('terminal theme hides navigation only on desktop, and the settings button clears the composer', () => {
  const desktop = css.match(/@media \(min-width: 1024px\) \{\s*:root\[data-theme="terminal"\][\s\S]*?\r?\n\}/)[0];
  const outside = css.replace(desktop, '');
  for (const selector of ['.sidebar', '.mobile-nav']) {
    const rule = `:root[data-theme="terminal"] ${selector} { display: none !important; }`;
    assert.ok(desktop.includes(rule));
    assert.ok(!outside.includes(rule));
  }
  assert.match(css, /bottom: calc\(var\(--input-area-h\) \+ var\(--mobile-nav-h\)/);
});
