import { randomUUID } from 'crypto'
import { Server, Socket } from 'socket.io'
import { addPlayer, getPlayer, removePlayer, heartbeat, PlayerConn } from './player'
import { createRoom, getRoom, joinRoom, leaveRoom, deleteRoom, Room } from './room'
import { Game, GameEventBus } from './game'
import { Card, Suit, identifyCombo, canBeat } from 'kbao-core'
import { decideRequestBid, decidePlay, pickGiveCard } from './bot-ai'

const BOT_NAMES = ['阿泰', '阿和', '老K', '包哥', '小牌']
const RESERVE_MS = 90_000

// 最多 9 张手牌，枚举组合，与实际出牌共用判型、压牌规则。
function legalPlays(game: Game, hand: Card[]) {
  const plays = []
  for (let mask = 1; mask < 1 << hand.length; mask++) {
    const combo = identifyCombo(hand.filter((_, i) => mask & (1 << i)))
    if (combo && canBeat(combo, game.getLastPlay())) {
      plays.push({mask, type: combo.type, rank: combo.rank, size: combo.cards.length})
    }
  }
  const weight = (type: string) => type === 'quadruple' ? 2 : type === 'triple' ? 1 : 0
  return plays.sort((a, b) => weight(a.type) - weight(b.type) || b.size - a.size || a.rank - b.rank)
}

function roster(io: Server, room: Room) {
  return {
    roomCode: room.roomCode, playerCount: room.playerCount,
    debug: room.debug, openCards: room.openCards,
    players: room.players.map(p => ({
      id: p.socketId, name: p.name, seat: p.seat, host: p.socketId === room.hostId,
      bot: !!p.isBot, online: !!p.isBot || io.sockets.sockets.has(p.socketId),
    })),
  }
}

// 每个连接只接收自己的手牌和合法操作。回牌和重连凭据不广播。
function sync(io: Server, room: Room) {
  const game = room.game
  const list = roster(io, room)
  const phase = game?.getPhase()
  const hands = game?.getHands()
  const state = game && hands && {
    phase, currentTurn: game.getCurrentTurn(), startingSeat: game.getStartingSeat(),
    bankerSeat: game.getBankerSeat(), multiplier: game.getMultiplier(),
    lastPlay: game.getLastPlay(), lastPlaySeat: game.getLastPlaySeat(),
    counts: hands.map(h => h.length), history: game.getRoundHistory(),
    moves: game.getMoves(), ready: game.getReadySeats(),
    remaining: phase === 'settlement' ? hands : undefined,
  }
  for (const p of room.players) {
    if (p.isBot || !list.players[p.seat].online) continue
    const hand = hands?.[p.seat]
    const plays = game && hand && phase === 'playing' && p.seat === game.getCurrentTurn()
      ? legalPlays(game, hand) : []
    io.to(p.socketId).emit('table:state', { ...list, ...state, seat: p.seat, hand, plays })
  }
}

function nickname(name: unknown) {
  return typeof name === 'string' && name.trim() ? Array.from(name.trim()).slice(0, 8).join('') : '玩家'
}

export function setupSocket(io: Server): void {
  const sessions = new Map<string, {player: PlayerConn; timer?: NodeJS.Timeout}>()
  const tokens = new WeakMap<PlayerConn, string>()

  function attach(socket: Socket, room: Room, player: PlayerConn) {
    const token = randomUUID()
    tokens.set(player, token)
    sessions.set(token, {player})
    socket.join(room.roomCode)
    socket.emit('room:token', token)
    sync(io, room)
  }

  function release(player: PlayerConn) {
    const token = tokens.get(player)
    if (!token) return
    clearTimeout(sessions.get(token)?.timer)
    sessions.delete(token)
    tokens.delete(player)
    const room = player.roomId && getRoom(player.roomId)
    if (!room) return

    const {roomCode, game} = room
    const oldPlayers = roster(io, room).players
    game?.dispose()
    room.game = null
    io.sockets.sockets.get(player.socketId)?.leave(roomCode)
    leaveRoom(player)
    if (room.players.every(p => p.isBot)) return deleteRoom(roomCode)
    if (game) {
      io.to(roomCode).emit('game:left', {
        playerName: player.name, history: game.getRoundHistory(), oldPlayers,
      })
    }
    io.to(roomCode).emit('room:joined', roster(io, room))
    sync(io, room)
  }

  io.on('connection', (socket: Socket) => {
    function fail(message = '操作失败，请重试') {
      socket.emit('error', {message})
    }
    function register(name: unknown) {
      const player = getPlayer(socket.id) || addPlayer(socket, nickname(name))
      if (!player.roomId && name) player.name = nickname(name)
      return player
    }

    socket.on('join', data => { register(data?.name) })
    socket.on('pong', () => heartbeat(socket.id))
    socket.on('room:resume', (token: string) => {
      if (getPlayer(socket.id)?.roomId) return
      const session = sessions.get(token)
      const old = session?.player
      const room = old?.roomId && getRoom(old.roomId)
      if (!session || !old || !room || room.players[old.seat] !== old) {
        socket.emit('room:expired')
        return
      }

      // 刷新时新连接可能先到，先注销旧映射，避免旧断开事件释放新座位。
      clearTimeout(session.timer)
      sessions.delete(token)
      tokens.delete(old)
      removePlayer(old.socketId)
      io.sockets.sockets.get(old.socketId)?.disconnect(true)
      const player = addPlayer(socket, old.name)
      player.roomId = room.roomCode
      player.seat = old.seat
      room.players[player.seat] = player
      if (room.hostId === old.socketId) room.hostId = socket.id
      attach(socket, room, player)
    })

    socket.on('room:create', data => {
      const player = register(data?.name)
      if (player.roomId) return fail('请先退出当前房间')
      const count = data?.playerCount ?? 4
      if (![4, 5, 6].includes(count)) return fail('请选择 4 至 6 人')
      const room = createRoom(player, count, data?.debug === true, data?.openCards === true)
      if (room.debug || room.openCards) {
        for (let i = 1; i < count; i++) {
          const botId = 'bot_' + room.roomCode + '_' + i
          room.players.push({
            socketId: botId, playerId: botId, name: BOT_NAMES[i - 1],
            roomId: room.roomCode, seat: i, lastHeartbeat: Date.now(), isBot: true,
          })
        }
      }
      socket.emit('room:created', roster(io, room))
      attach(socket, room, player)
    })

    socket.on('room:join', data => {
      const player = register(data?.name)
      if (player.roomId) return fail('请先退出当前房间')
      const code = data?.roomCode
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return fail('请输入 6 位房间号')
      const result = joinRoom(player, code)
      if (!result.ok) return fail(result.reason)
      const room = getRoom(code)!
      attach(socket, room, player)
      io.to(code).emit('room:joined', roster(io, room))
    })

    socket.on('room:leave', () => {
      const player = getPlayer(socket.id)
      if (player) release(player)
      socket.emit('room:left')
    })

    socket.on('room:start', () => {
      const player = getPlayer(socket.id)
      const room = player?.roomId && getRoom(player.roomId)
      if (!room || room.hostId !== socket.id) return fail('只有房主可以开始游戏')
      if (room.game) return fail('对局已经开始')
      if (room.players.length !== room.playerCount || roster(io, room).players.some(p => !p.online)) {
        return fail('请等待所有玩家入座并上线')
      }
      const bus = createEventBus(io, room)
      room.game = new Game(room.roomCode, room.playerCount, bus, room.debug, room.openCards)
      room.game.start()
    })

    function action(fn: (game: Game, seat: number) => {ok: boolean; reason?: string}, play = false) {
      const player = getPlayer(socket.id)
      const room = player?.roomId && getRoom(player.roomId)
      if (!player || !room || !room.game) return fail('对局尚未开始')
      const result = fn(room.game, player.seat)
      if (!result.ok) {
        if (play) socket.emit('play:reject', {reason: result.reason})
        else fail(result.reason)
      }
    }
    socket.on('bid:submit', data => action((game, seat) => game.submitBid(seat, data?.bid)))
    socket.on('play:submit', data => action((game, seat) => game.submitPlay(seat, data?.cards), true))
    socket.on('play:pass', () => action((game, seat) => game.pass(seat)))

    function ready() {
      const player = getPlayer(socket.id)
      const room = player?.roomId && getRoom(player.roomId)
      if (!player || !room || !room.game) return fail('对局尚未开始')
      const game = room.game
      const history = game.getRoundHistory()
      if (game.getPhase() !== 'settlement' || history[history.length - 1]?.bidType === 'dole') {
        return fail('当前不能开始下一局')
      }
      game.markReady(player.seat)
      for (const p of room.players) if (p.isBot) game.markReady(p.seat)
      if (game.allReady()) game.nextRound()
      else sync(io, room)
    }
    socket.on('game:ready', ready)
    socket.on('game:next', ready)

    socket.on('disconnect', () => {
      const player = removePlayer(socket.id)
      if (!player?.roomId) return
      const room = getRoom(player.roomId)
      const session = sessions.get(tokens.get(player) || '')
      if (room && session) {
        session.timer = setTimeout(() => release(player), RESERVE_MS)
        sync(io, room)
      }
    })
  })
}

// ─── 事件总线（Game → Socket.IO）───

function createEventBus(io: Server, table: Room): GameEventBus {
  function botDelay(type: 'bid' | 'play'): number {
    if (type === 'bid') return 1200 + Math.random() * 800 // 要牌：1.2~2s，出牌2倍
    return 600 + Math.random() * 400 // 出牌：0.6~1s
  }

  function autoBid(roomCode: string, seat: number, phase: 'charge' | 'request'): void {
    const game = table.game
    setTimeout(() => {
      const room = getRoom(roomCode)
      if (room?.game !== game) return
      if (!room?.game || room.game.getPhase() !== `bidding-${phase}` || room.game.getCurrentTurn() !== seat) return

      if (phase === 'charge') {
        room.game.submitBid(seat, { type: 'pass', seat })
      } else {
        const hands = room.game.getHands()
        const decision = decideRequestBid({
          seat,
          startingSeat: room.game.getStartingSeat(),
          isFirstGame: room.game.isFirstGame(),
          hand: hands[seat],
          hasHeart4: room.game.hasHeart4(seat),
        })

        const giveCard = decision.giveCard || pickGiveCard(hands[seat])
        if (decision.shouldRequest && decision.card && room.game.submitBid(seat, {
          type: 'request', seat, card: decision.card, giveCard,
        }).ok) return
        if (seat !== room.game.getStartingSeat()) {
          room.game.submitBid(seat, { type: 'pass', seat })
          return
        }
        // 起始人必须要牌，即便策略未给出合规组合也能继续。
        for (const suit of ['spade', 'heart', 'club', 'diamond'] as Suit[]) {
          for (const rank of [12, 11, 10, 9, 7, 6, 5, 4] as const) {
            if (room.game.submitBid(seat, {
              type: 'request', seat, card: {suit, rank}, giveCard,
            }).ok) return
          }
        }
      }
    }, botDelay('bid'))
  }

  function autoPlay(roomCode: string, seat: number): void {
    const game = table.game
    setTimeout(() => {
      const room = getRoom(roomCode)
      if (room?.game !== game) return
      if (!room?.game || room.game.getPhase() !== 'playing' || room.game.getCurrentTurn() !== seat) return
      const hands = room.game.getHands()
      const hand = hands[seat]
      if (!hand || hand.length === 0) return

      const isOpenCards = room.game.isOpenCards()
      const decision = decidePlay({
        seat,
        bankerSeat: room.game.getBankerSeat(),
        lastPlay: room.game.getLastPlay(),
        lastPlaySeat: room.game.getLastPlaySeat(),
        playerCount: room.game.getPlayerCount(),
        hand,
        handCounts: hands.map(h => h.length),
        // 明牌模式：传人类玩家的手牌给机器人
        humanHands: isOpenCards
          ? room.players
              .filter(p => !p.isBot)
              .map(p => hands[p.seat])
              .flat()
          : undefined,
      })

      if (!decision.pass && decision.cards && room.game.submitPlay(seat, decision.cards).ok) return
      if (room.game.getLastPlay()) room.game.pass(seat)
      else room.game.submitPlay(seat, [hand[hand.length - 1]])
    }, botDelay('play'))
  }

  return {
    emitDeal(roomCode, hands) {
      const room = getRoom(roomCode)
      if (!room) return
      room.players.forEach((p, i) => {
        if (!p.isBot) {
          io.to(p.socketId).emit('game:deal', {
            hand: hands[i],
            handCounts: hands.map(h => h.length),
            playerCount: room.playerCount,
            seat: i,
          })
        }
      })
    },

    emitPhase(roomCode, phase, currentTurn) {
      io.to(roomCode).emit('game:phase', { phase, currentTurn })
      sync(io, table)
    },

    emitBidAsk(roomCode, seat, phase) {
      const room = getRoom(roomCode)
      if (!room) return
      const p = room.players[seat]
      if (!p) return
      if (p.isBot) {
        autoBid(roomCode, seat, phase)
        return
      }
      const canPass = phase === 'charge' || seat !== room.game?.getStartingSeat()
      io.to(p.socketId).emit('bid:ask', { seat, phase, canPass })
    },

    emitBidResult(roomCode, bids, bankerSeat, multiplier) {
      io.to(roomCode).emit('bid:result', {
        bids: bids.map(b => ({
          type: b.type,
          seat: b.seat,
          card: b.type === 'request' ? b.card : undefined,
        })),
        bankerSeat,
        multiplier,
      })
    },

    emitCardSwapped(roomCode, requesterSeat, holderSeat, wantedCard, requesterNewHand, holderNewHand) {
      const room = getRoom(roomCode)
      if (!room) return
      // 公开广播：谁要了谁的什么牌（花色+数字可见）
      io.to(roomCode).emit('game:card-swapped', {
        requesterSeat,
        holderSeat,
        card: wantedCard,        // 要的目标牌 — 公开
        // 不给 giveCard 信息 — 给出去的牌保密
      })
      // 私下发送：要牌者收到自己新手牌
      const rp = room.players[requesterSeat]
      if (rp && !rp.isBot) {
        io.to(rp.socketId).emit('game:hand-update', { hand: requesterNewHand })
      }
      // 私下发送：被要牌者收到自己新手牌
      const hp = room.players[holderSeat]
      if (hp && !hp.isBot) {
        io.to(hp.socketId).emit('game:hand-update', { hand: holderNewHand })
      }
    },

    emitPlayAsk(roomCode, seat, comboType, lastPlay) {
      const room = getRoom(roomCode)
      if (!room) return
      const p = room.players[seat]
      if (!p) return
      if (p.isBot) {
        autoPlay(roomCode, seat)
        return
      }
      io.to(p.socketId).emit('play:ask', {
        seat,
        comboType,
        lastPlay: lastPlay ? { type: lastPlay.type, cards: lastPlay.cards, rank: lastPlay.rank, length: lastPlay.length } : null,
      })
    },

    emitPlayReject(roomCode, seat, reason) {
      const room = getRoom(roomCode)
      if (!room) return
      const p = room.players[seat]
      if (p && !p.isBot) io.to(p.socketId).emit('play:reject', { reason })
    },

    emitPlayResult(roomCode, seat, combo, isPass) {
      io.to(roomCode).emit('play:result', {
        seat,
        isPass,
        combo: combo ? { type: combo.type, cards: combo.cards, rank: combo.rank, length: combo.length } : null,
        handCount: getRoom(roomCode)?.game?.getHands()[seat]?.length ?? 0,
      })
    },

    emitGameOver(roomCode, bankerWin, payouts, multiplier, bidType, hands) {
      io.to(roomCode).emit('game:over', { bankerWin, payouts, multiplier, bidType, hands })
      sync(io, table)
    },

    emitDole(roomCode, doleSeat, payouts, multiplier) {
      io.to(roomCode).emit('game:dole', { doleSeat, payouts, multiplier })
      sync(io, table)
    },

    emitNextRound(roomCode) {
      io.to(roomCode).emit('game:next')
    },
  }
}
