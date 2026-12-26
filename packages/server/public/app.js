'use strict'

const socket = io({autoConnect:false, reconnectionDelayMax:3500})
const modes = ['好友对局','人机练习','明牌挑战']
const tips = ['分享房间号，邀请好友一起玩。','与电脑对战，电脑看不到你的手牌。','更有挑战，电脑可以看到你的手牌。']
let state = null
let busy = false
let joining = false
let pending = ''
let timeout
let toastTimer
let dialogType
let resultKey = ''
let autoStart = false
let token = ''
try {
  token = sessionStorage.getItem('kbao-seat') || ''
  $('nickname').value = localStorage.getItem('kbao-player') || ''
} catch {}
function saveToken(value) {
  token = value
  try {
    if (value) sessionStorage.setItem('kbao-seat',value)
    else sessionStorage.removeItem('kbao-seat')
  } catch {}
}
function toast(message) {
  const el = $('toast')
  const target = $('modal').open ? $('modal') : document.body
  target.append(el)
  el.textContent = message
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, 3050)
}
function modal(type,title,html) {
  $('soundSettings').close()
  $('content').onclick = null
  dialogType = type
  $('modalTitle').textContent = title
  $('content').innerHTML = html
  if (!$('modal').open) $('modal').showModal()
  $('modal').scrollTop = 0
}
function dismiss() {
  $('modal').close()
  dialogType = ''
}
$('modal').addEventListener('cancel', () => {dialogType = ''})
function refreshTheme() {
  const dark = document.documentElement.dataset.theme === 'night'
  $('theme').innerHTML = icon(dark?'sun':'moon')
  $('theme').setAttribute('aria-label',dark?'切换至日间模式':'切换至夜间模式')
  document.querySelector('meta[name=theme-color]').content = dark?'#181d32':'#fff9ea'
}
refreshTheme()
$('theme').onclick = () => {
  const root = document.documentElement
  root.dataset.theme = root.dataset.theme === 'night' ? 'day' : 'night'
  try { localStorage.setItem('kbao-theme',root.dataset.theme) } catch {}
  refreshTheme()
}

function buttons() {
  $('submit').disabled = busy || !socket.connected
  $('submit').querySelector('span').textContent = joining ? '加入房间' :
    $('setup').elements.mode.value === '0' ? '创建房间' : '开始游戏'
  $('game').classList.toggle('locked',busy || !socket.connected)
  if (state && !state.phase) {
    const full = state.players.length === state.playerCount
    const host = state.players[state.seat].host
    const online = state.players.every(p => p.online)
    $('start').disabled = !full || !host || !online || busy || !socket.connected
    $('start').textContent = !online ? '等待玩家重连' : !full ? '还差 '+(state.playerCount-state.players.length)+' 人' :
      host ? '开始游戏' : '等待房主开始'
  }
}
function tab(join) {
  joining = join
  $('create').setAttribute('aria-pressed',String(!join))
  $('join').setAttribute('aria-pressed',String(join))
  $('createOptions').hidden = join
  $('joinOptions').hidden = !join
  $('code').disabled = !join
  $('code').required = join
  buttons()
}
$('create').onclick = () => tab(false)
$('join').onclick = () => tab(true)
$('setup').onchange = () => {
  $('tip').textContent = tips[$('setup').elements.mode.value]
  buttons()
}
$('code').oninput = () => { $('code').value = $('code').value.replace(/\D/g,'').slice(0,6) }
$('nickname').oninput = () => $('nickname').setCustomValidity('')
$('random').onclick = () => {
  const pick = items => items[Math.floor(Math.random()*items.length)]
  $('nickname').value = pick(['赣江','泰和','白鹭','云端','山间','金牌','晚霞','顺风']) + pick(['小猫','阿福','牌手','橘子','小鹿','飞鱼','麻雀','团子'])
  $('nickname').setCustomValidity('')
}
$('setup').onsubmit = e => {
  e.preventDefault()
  const name = $('nickname').value.trim()
  if (!name) {
    $('nickname').setCustomValidity('请输入昵称')
    return $('nickname').reportValidity()
  }
  try {localStorage.setItem('kbao-player',name)} catch {}
  const mode = $('setup').elements.mode.value
  const playerCount = Number($('setup').elements.count.value)
  autoStart = !joining && mode !== '0'
  if (joining) emit('room:join',{name,roomCode:$('code').value})
  else emit('room:create',{name,playerCount,debug:mode==='1',openCards:mode==='2'})
}
const invite = new URLSearchParams(location.search).get('room')
if (/^\d{6}$/.test(invite)) {
  $('code').value = invite
  tab(true)
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制')
  } catch {
    modal('copy','长按或选中复制','<input aria-label="邀请信息" readonly value="'+escapeText(text)+'">')
    $('content').firstChild.select()
  }
}
$('number').onclick = () => copy(state.roomCode)
$('share').onclick = () => copy(location.origin + '/?room=' + state.roomCode)
$('start').onclick = () => emit('room:start')

function waiting() {
  $('modeName').textContent = modes[state.openCards?2:state.debug?1:0]
  $('number').textContent = state.roomCode
  $('joined').textContent = state.players.length+' / '+state.playerCount
  $('invite').hidden = !!(state.debug || state.openCards)
  $('seats').innerHTML = Array.from({length:state.playerCount}, (_,i) => {
    const p = state.players[i]
    if (!p) return '<div class="seat empty">＋ 等待加入</div>'
    const label = !p.online?'重连中':p.bot?'电脑':p.host?'房主':'已入座'
    return '<div class="seat">'+avatar(i)+'<div><b>'+playerName(p)+'</b><small>'+label+(i===state.seat?' · 你':'')+'</small></div></div>'
  }).join('')
  buttons()
  if (autoStart && (state.debug || state.openCards)) {
    autoStart = false
    emit('room:start')
  }
}
function connection(message,online=false) {
  $('status').classList.toggle('online',online)
  $('status').textContent = message
  buttons()
}
function unlock() {
  clearTimeout(timeout)
  busy = false
  pending = ''
  buttons()
}
function emit(event,data) {
  if (!socket.connected) return toast('正在重连，请稍后')
  if (busy) return
  busy = true
  pending = event
  buttons()
  // 超时只重新同步，不自动重放出牌或开局指令。
  timeout = setTimeout(() => {
    socket.disconnect().connect()
  }, 10000)
  socket.emit(event,data)
}
function failure(reason) {
  unlock()
  autoStart = false
  toast(reason || '请重试')
}
function home() {
  window.kbaoSound?.clearEffects()
  dismiss()
  $('toast').hidden = true
  saveToken('')
  state = null
  autoStart = false
  resultKey = ''
  unlock()
  document.body.classList.remove('playing')
  $('game').hidden = $('waiting').hidden = true
  $('lobby').hidden = $('setup').hidden = false
  $('hand').replaceChildren()
  $('hand').dataset.key = ''
  $('code').value = ''
  tab(false)
  connection('已连接',true)
}
socket.on('connect', () => {
  unlock()
  if (token) {
    connection('正在恢复牌局')
    emit('room:resume',token)
  } else connection('已连接',true)
})
socket.on('connect_error',() => connection('连接失败，正在重试…'))
socket.on('disconnect', reason => {
  window.kbaoSound?.clearEffects()
  unlock()
  if (reason === 'io server disconnect') {
    saveToken('')
    home()
    toast('座位已在其他页面恢复')
    socket.connect()
  }
  connection(token?'已断线，正在重连 · 保座 90 秒':'正在重连…')
})
socket.on('room:token',saveToken)
socket.on('room:left',home)
socket.on('room:expired', () => {home();toast('座位已释放，请重新加入房间')})
socket.on('error', e => failure(e.message))
socket.on('play:reject', e => failure(e.reason))
socket.on('game:left', e => {
  dismiss()
  resultKey = ''
  modal('ended','对局已结束','<p>'+escapeText(e.playerName)+' 已离开。其余玩家已回到房间，可以邀请好友补位。</p>'+scores(e.history,e.oldPlayers)+button('close','回到房间','gold wide'))
})
socket.on('table:state', next => {
  const last = state
  const resumed = pending === 'room:resume'
  if (last?.phase !== next.phase) $('toast').hidden = true
  state = next
  unlock()
  connection('已连接',true)
  if (location.search) history.replaceState(null,'',location.pathname)
  $('lobby').hidden = Boolean(next.phase)
  $('game').hidden = !next.phase
  $('setup').hidden = true
  $('waiting').hidden = Boolean(next.phase)
  document.body.classList.toggle('playing',!!next.phase)
  if (next.phase) renderTable(last)
  else waiting()
  if (!resumed) window.kbaoSound?.transition(last, next)
  if (resumed) toast('已回到原座位')
})
socket.connect()

const myTurn = () => state.currentTurn === state.seat
const who = seat => seat === state.seat ? '你' : playerName(state.players[seat])
const phaseText = phase => ({'bidding-charge':'叫冲','bidding-request':'要牌','playing':'出牌','settlement':'结算'})[phase]
function outcome(h) {
  return h.bidType === 'dole' ? '低保' : h.bankerWin ? '庄家胜' : '闲家胜'
}
function moveText(move) {
  if (!move) return ''
  return who(move.seat) + ' ' + (move.from !== undefined ? '向 '+who(move.from)+' ' : '') + move.action +
    (move.cards ? ' '+move.cards.map(cardText).join(' ') : '')
}
function medal(p) {
  return p.seat === state.bankerSeat ? '<b class="banker">庄</b>' : ''
}
function renderTable(last) {
  const {phase,seat,players,history,currentTurn,counts,moves,lastPlay} = state
  const end = phase==='settlement'
  const deal = !last?.phase || (!end && last.phase==='settlement')
  const round = history.length + (end?0:1)
  if (deal || last?.currentTurn !== currentTurn) hintIndex = 0
  if (deal) {
    dismiss()
    resultKey = ''
  }
  if (dialogType==='swap' && (!myTurn() || phase !== 'bidding-request')) dismiss()
  const mode = state.openCards ? '明牌挑战' : state.debug ? '人机练习' : state.roomCode
  $('info').innerHTML = '<span>'+mode+'</span><b>第 '+round+' 局</b><span>'+phaseText(phase)+'</span><strong>× '+state.multiplier+'</strong>'
  // 按行动顺序从左至右排列，以自己为底边。
  const others = Array.from({length:players.length-1},(_,i)=>players[(seat-1-i+players.length)%players.length])
  $('opponents').innerHTML = others.map(p => {
    const acting = !end && p.seat===currentTurn
    const recent = moves.findLast(m=>m.seat===p.seat)
    const action = recent?.action
    const summary = action==='出牌' && recent.cards.length <= 2 ? recent.cards.map(cardText).join(' ') : action
    const label = !p.online?'重连中':end?(state.ready.includes(p.seat)?'已准备':'结算'):acting?phaseText(phase)+'中':
      phase==='playing' && !['出牌','不出'].includes(action) ? '等待' : summary || '等待'
    return '<div class="opponent'+(acting?' active':'')+(!p.online?' offline':'')+'">'+avatar(p.seat)+
      '<div class="opname">'+medal(p)+'<b>'+playerName(p)+'</b></div><div class="remaining">'+counts[p.seat]+' 张</div><div class="last">'+label+'</div></div>'
  }).join('')
  $('mine').innerHTML = avatar(seat)+medal(players[seat])+'<b>'+playerName(players[seat])+'</b><span>'+counts[seat]+' 张</span><span>总分 '+points(score(history,seat))+'</span>'
  let center
  if (lastPlay) {
    const bomb = lastPlay.type==='triple'||lastPlay.type==='quadruple'
    center = '<div class="combo'+(bomb?' boom':'')+'">'+who(state.lastPlaySeat)+' · '+combos[lastPlay.type]+'</div>'+stack(lastPlay.cards)
  } else if (phase==='bidding-request' && moves.some(m=>m.from!==undefined)) {
    const swap = moves.findLast(m=>m.from!==undefined)
    center = '<div class="combo">'+who(swap.seat)+' 向 '+who(swap.from)+' 要牌</div>'+stack(swap.cards)
  } else {
    const title = phase==='playing' ? '自由出牌' : end?'本局结束':phase==='bidding-charge'?'是否冲牌？':'选择要牌'
    const sub = phase==='playing' ? who(currentTurn)+' 先出' : phase==='bidding-charge' ? '冲牌做庄 · 5 倍计分' : '首家必须要牌 · K 不可交换'
    center = '<div class="watermark" aria-hidden="true">♠ ♥ ♣ ♦</div><strong>'+title+'</strong><span>'+sub+'</span>'
  }
  if ($('trick').dataset.html !== center) {
    $('trick').innerHTML = center
    $('trick').dataset.html = center
  }
  showHand(deal)
  $('hand').inert = phase !== 'playing'
  updateActions()
  if (end) {
    const key = state.roomCode+'-'+round
    if (resultKey !== key || dialogType==='result') settlement()
    resultKey = key
  }
  if (dialogType==='history') showHistory()
}
function updateActions() {
  const {phase,seat,lastPlay,plays,currentTurn} = state
  const turn = myTurn()
  const actor = state.players[currentTurn]
  const valid = plays.find(p => p.mask===selected)
  const waiting = '等待 '+playerName(actor)+(actor.online?' '+phaseText(phase):' 重连')
  let text = waiting, html = ''
  if (phase==='settlement') {
    text = '本局结束'
    html = button('result','查看结算','gold')
  } else if (phase==='playing') {
    if (turn) text = selected ? (valid?'已选 · '+combos[valid.type]:'牌型不符或压不过上家') :
      !plays.length ? '没有能压过的牌' : lastPlay?'轮到你出牌':'你先出 · 可滑动选牌'
    html = button('pass','不出','',!turn || !lastPlay) +
      button('hint',icon('bulb')+'提示','',!turn || !plays.length) +
      button('play','出牌','gold',!turn || !valid)
  } else if (phase==='bidding-charge') {
    if (turn) text = '轮到你叫冲'
    html = button('skip','不冲','',!turn)+button('charge','冲 · 5 倍','gold',!turn)
  } else {
    const first = seat===state.startingSeat
    if (turn) text = first?'你是首家，必须要牌':'轮到你要牌'
    html = button('skip','不要','',!turn || first)+button('swap','要牌','gold',!turn)
  }
  $('prompt').innerHTML = text
  $('prompt').classList.toggle('turn',turn && phase!=='settlement')
  if ($('actions').dataset.html !== html) {
    $('actions').innerHTML = html
    $('actions').dataset.html = html
  }
}
function scores(history,players) {
  if (!history.length) return ''
  return '<h3>累计得分</h3>'+players.map(p=>'<div class="score">'+avatar(p.seat)+playerName(p)+'<b>'+points(score(history,p.seat))+'</b></div>').join('')
}
function showHistory() {
  const {history,players,moves,seat} = state
  const rounds = history.map((r,i)=>'<li>第 '+(i+1)+' 局 · '+outcome(r)+' × '+r.multiplier+' · 你 '+points(r.payouts[seat])+'</li>').reverse().join('')
  modal('history','牌局记录',(moves.length?'<h3>本局动态</h3><ol class="moves">'+moves.slice().reverse().map(m=>'<li>'+moveText(m)+'</li>').join('')+'</ol>':'<p>本局还没有操作。</p>')+
    scores(history,players)+(rounds?'<h3>历史战绩</h3><ul>'+rounds+'</ul>':''))
}
function settlement() {
  const {history,seat,players,ready,remaining} = state
  const h = history.at(-1)
  const dole = h.bidType==='dole'
  const win = h.payouts[seat]>0
  const list = players.map(p => {
    const i = p.seat
    return '<div class="score">'+avatar(i)+'<div>'+medal(p)+playerName(p)+(i===seat?'（你）':'')+
      '<small>'+(remaining[i].map(cardText).join(' ')||'已出完')+'</small></div><b>'+points(h.payouts[i])+'</b></div>'
  }).join('')
  const next = dole?'<p>即将自动发牌…</p>':button('ready',ready.includes(seat)?'等待其他玩家 · '+ready.length+'/'+players.length:'准备下一局','gold wide',ready.includes(seat))
  modal('result','第 '+history.length+' 局 · '+outcome(h),
    '<div class="result '+(win?'win':'')+'">'+(win?'✦ ':'')+points(h.payouts[seat])+' 分'+(win?' ✦':'')+'</div>'+list+next+button('leave','退出房间','wide'))
}
let wanted, give
function swapDialog() {
  wanted = give = null
  const disabled = new Set([...state.hand,...state.moves.flatMap(m=>m.cards||[])].map(cardKey))
  const ranks = [4,5,6,7,9,10,11,12]
  const options = Object.keys(suits).map(s=>ranks.map(n=>({suit:s,rank:n}))).flat()
  const choices = (cards,field) => cards.map((c,i) => '<button class="pick '+color(c)+'" data-'+field+'="'+i+'" aria-label="'+cardName(c)+'" aria-pressed="false"'+
    ((field==='want'?disabled.has(cardKey(c)):c.rank===13)?' disabled':'')+'>'+cardText(c)+'</button>').join('')
  modal('swap','要牌换牌','<h3>想要的牌</h3><div class="pickgrid">'+choices(options,'want')+'</div>'+
    '<h3>换出的手牌</h3><div class="pickgrid give">'+choices(state.hand,'give')+'</div>'+
    '<p>不能换 K、要自己的牌或重复要牌。</p>'+button('exchange','确认换牌','wide gold',true))
  $('content').onclick = e => {
    const pick = e.target.closest('.pick')
    if (!pick) return
    if (pick.dataset.want!==undefined) wanted = options[pick.dataset.want]
    else give = state.hand[pick.dataset.give]
    for (const b of pick.parentElement.children) b.setAttribute('aria-pressed',String(b===pick))
    const ok = $('content').querySelector('[data-action="exchange"]')
    ok.disabled = !wanted || !give
    if (!ok.disabled) ok.textContent = '用 '+cardText(give)+' 换 '+cardText(wanted)
  }
}

document.addEventListener('click',event => {
  const action = event.target.closest('[data-action]')?.dataset.action
  switch(action) {
    case 'close': dismiss(); break
    case 'rules': modal('rules','泰和 K 包玩法',$('rules').innerHTML); break
    case 'history': showHistory(); break
    case 'leave':
      if (!state.phase) emit('room:leave')
      else modal('leave','退出房间？','<p>退出将释放你的座位，结束这桌对局。短暂断线后，在原标签页 90 秒内重连可以继续。</p>'+button('close','留在牌桌','wide gold')+button('confirmLeave','确认退出','wide'))
      break
    case 'confirmLeave': emit('room:leave'); break
    case 'charge': emit('bid:submit',{bid:{type:'charge'}}); break
    case 'skip': emit('bid:submit',{bid:{type:'pass'}}); break
    case 'swap': swapDialog(); break
    case 'exchange': emit('bid:submit',{bid:{type:'request',card:wanted,giveCard:give}}); break
    case 'hint': select(state.plays[hintIndex++ % state.plays.length].mask); break
    case 'play': emit('play:submit',{cards:state.hand.filter((_,i)=>selected & (1<<i))}); break
    case 'pass': select(0);emit('play:pass'); break
    case 'ready': emit('game:ready'); break
    case 'result': settlement(); break
  }
})
