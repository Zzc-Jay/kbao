// Build core + server first. Run with node --test test/table.test.cjs (Node 22+).
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { Server } = require('socket.io')
const client = require('../node_modules/socket.io/client-dist/socket.io.js')
const { setupSocket } = require('../dist/socket')
const { setupWebSocket } = require('../dist/ws-handler')
const { getRoom } = require('../dist/room')
const { once } = require('node:events')
const WebSocket = require('ws')
const server = http.createServer()
const io = new Server(server)
setupSocket(io)
setupWebSocket(server)
let url
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  url = 'http://127.0.0.1:' + server.address().port
})
after(() => io.close())

function wait(s, event, match = () => true) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timeout waiting for ' + event)), 3000)
    function done(value) {
      if (!match(value)) return
      clearTimeout(timeout)
      s.off(event, done)
      resolve(value)
    }
    s.on(event, done)
  })
}
async function connect() {
  const s = client(url, { transports: ['websocket'], forceNew: true, reconnection: false })
  s.on('table:state', state => { s.state = state })
  s.on('room:token', token => { s.token = token })
  await wait(s, 'connect')
  return s
}
async function send(s, event, payload, response = 'table:state') {
  const next = wait(s, response)
  s.emit(event, payload)
  return next
}
async function leave(s) {
  if (s.connected) {
    await send(s, 'room:leave', {}, 'room:left')
    s.close()
  }
}
async function table(count) {
  const players = [await connect()]
  const {roomCode} = await send(players[0], 'room:create', {playerCount: count, name:'同名'})
  while (players.length < count) {
    const peer = await connect()
    players.push(peer)
    await step(players, players.length - 1, 'room:join', {roomCode, name:'同名'})
  }
  return {players, roomCode}
}
async function step(players, seat, event, payload) {
  const next = Promise.all(players.map(s => wait(s, 'table:state')))
  players[seat].emit(event, payload)
  return (await next)[0]
}
for (const count of [4, 5, 6]) {
  test(count + ' players, restore active seat, charge, play to settlement, ready and leave', async t => {
    const {players, roomCode} = await table(count)
    t.after(async () => { for (const s of players) await leave(s) })
    await send(players[1], 'room:start', {}, 'error')
    let state = await step(players, 0, 'room:start')
    const seat = state.currentTurn
    const actor = players[seat]
    const hand = actor.state.hand
    assert.equal(hand.length, Math.floor(36 / count))
    assert(hand.some(c => c.suit === 'heart' && c.rank === 4))
    assert.equal(new Set(players.flatMap(s => s.state.hand.map(c => c.suit + c.rank))).size, count * hand.length)
    assert(players.every(s => !s.state.remaining && !JSON.stringify(s.state).includes(s.token)))
    assert.equal(state.players.length, count)
    await send(actor, 'game:next', {}, 'error')
    await send(players[0], 'room:start', {}, 'error')
    const observer = players[(seat + 1) % count]
    const offline = wait(observer, 'table:state', v => !v.players[seat].online)
    actor.close()
    await offline
    const recovery = await connect()
    players[seat] = recovery
    const online = wait(observer, 'table:state', v => v.players[seat].online)
    const restored = await send(recovery, 'room:resume', actor.token)
    await online
    assert.deepEqual(restored.hand, hand)
    assert.equal(restored.currentTurn, seat)
    assert.equal(restored.seat, seat)
    assert.notEqual(recovery.token, actor.token)
    const stale = await connect()
    await send(stale, 'room:resume', actor.token, 'room:expired')
    stale.close()
    state = await step(players, seat, 'bid:submit', {bid:{type:'charge', seat:99}})
    assert.equal(state.bankerSeat, seat)
    assert.equal(state.multiplier, 5)
    await send(recovery, 'play:submit', {cards:[hand[0], hand[0]]}, 'play:reject')
    await send(recovery, 'play:pass', {}, 'error')
    let budget = 180
    while (state.phase === 'playing' && --budget) {
      const turn = state.currentTurn
      const {hand, plays} = players[turn].state
      state = plays.length
        ? await step(players, turn, 'play:submit', {cards: hand.filter((_, i) => plays[0].mask & (1 << i))})
        : await step(players, turn, 'play:pass')
    }
    assert.equal(state.phase, 'settlement')
    assert.equal(state.history[0].payouts.reduce((a,b) => a+b), 0)
    assert(state.remaining.some(h => h.length === 0))
    for (let i = 0; i < count; i++) state = await step(players, i, 'game:ready')
    assert.equal(state.currentTurn, seat)
    assert.equal(state.bankerSeat, -1)
    assert.equal(state.lastPlay, null)
    assert.equal(state.multiplier, 1)
    assert.deepEqual(state.moves, [])
    const updated = wait(players[1], 'table:state', v => !v.phase)
    await leave(players[0])
    const lobby = await updated
    assert.equal(lobby.players[0].host, true)
    assert.equal(lobby.seat, 0)
    assert.equal(getRoom(roomCode).game, null)
  })
}

test('expired host seat ends the first round without an orphan table', async t => {
  const {players, roomCode} = await table(4)
  t.after(async () => { for (const s of players) await leave(s) })
  await step(players, 0, 'room:start')
  const observer = players[1]
  const ended = wait(observer, 'game:left')
  const updated = wait(observer, 'table:state', v => !v.phase)
  const realTimer = global.setTimeout
  // Accelerate only the server's reservation timer for this test.
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) =>
    realTimer(fn, ms === 90_000 ? 30 : ms, ...args))
  players[0].close()
  assert.equal((await ended).history.length, 0)
  const lobby = await updated
  assert.equal(lobby.players[0].host, true)
  assert.equal(lobby.players.length, 3)
  assert.equal(getRoom(roomCode).game, null)
  const late = await connect()
  await send(late, 'room:resume', players[0].token, 'room:expired')
  late.close()
})

test('native mini client can still create a room alongside Socket.IO', { timeout: 4000 }, async t => {
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws')
  t.after(() => ws.close())
  await once(ws,'open')
  const created = once(ws,'message')
  ws.send(JSON.stringify({event:'room:create',data:{name:'小程序',playerCount:4}}))
  const message = JSON.parse((await created)[0].toString())
  assert.equal(message.event,'room:created')
  const peer = await connect()
  t.after(() => peer.close())
  await send(peer,'room:join',{roomCode:message.data.roomCode},'error')
  ws.send(JSON.stringify({event:'room:leave'}))
})

for (const num of [1, 2]) {
  test('private exchange, ' + num + ' requesters', async t => {
    const {players} = await table(4)
    t.after(async () => { for (const s of players) await leave(s) })
    let state = await step(players, 0, 'room:start')
    const first = state.currentTurn
    const pass = {bid:{type:'pass'}}
    for (let i=0;i<4;i++) state = await step(players, state.currentTurn, 'bid:submit', pass)
    await send(players[first], 'bid:submit', pass, 'error')
    await send(players[first], 'bid:submit', {bid:{type:'charge'}}, 'error')
    for (let i=0;i<4;i++) {
      const seat = state.currentTurn
      if (i >= num) {
        state = await step(players, seat, 'bid:submit', pass)
        continue
      }
      const holder = players[(seat+2)%4]
      const card = holder.state.hand.find(c => c.rank < 13)
      const giveCard = players[seat].state.hand.find(c => c.rank < 13)
      await send(players[seat], 'bid:submit', {bid:{type:'request',card,giveCard:card}}, 'error')
      state = await step(players, seat, 'bid:submit', {bid:{type:'request',card,giveCard}})
      assert(holder.state.hand.some(c => c.suit === giveCard.suit && c.rank === giveCard.rank))
      assert(!JSON.stringify(state.moves).includes('giveCard'))
    }
    if (num === 1) {
      assert.equal(state.history[0].bidType, 'dole')
      assert.equal(state.history[0].payouts[first], 3)
      const next = await wait(players[0], 'table:state')
      assert.equal(next.currentTurn, first)
      assert.equal(next.phase, 'bidding-charge')
    } else {
      assert.equal(state.bankerSeat, (first+3)%4)
      assert.equal(state.multiplier, 2)
    }
  })
}
