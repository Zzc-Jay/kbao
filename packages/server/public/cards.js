'use strict'

const $ = id => document.getElementById(id)
const icon = name => '<svg aria-hidden="true" class="ico"><use href="#i-' + name + '"/></svg>'
const escapeText = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const suits = {heart:'♥',spade:'♠',diamond:'♦',club:'♣'}
const suitNames = {heart:'红桃',spade:'黑桃',diamond:'方块',club:'梅花'}
const combos = {single:'单张',pair:'对子',straight:'顺子','double-straight':'连对',triple:'三炸',quadruple:'四炸'}
const rank = value => ({11:'J',12:'Q',13:'K'})[value] || value
const cardName = c => suitNames[c.suit] + rank(c.rank)
const cardText = c => suits[c.suit] + rank(c.rank)
const cardKey = c => c.suit + c.rank
const color = c => c.suit === 'diamond' || c.suit === 'heart' ? 'red' : 'black'
const points = n => n > 0 ? '+' + n : n
const score = (history,seat) => history.reduce((sum,h) => sum + h.payouts[seat],0)
const playerName = p => escapeText(p.name)
const palette = [
  ['#ff9a32','#ffc555','#db5a28'],['#50b5ee','#97e4ff','#2776b7'],
  ['#f18eab','#ffc1ce','#bb4571'],['#8ac562','#bfe78a','#538b3a'],
  ['#9c87e8','#cab3ff','#7956b4'],['#919cad','#cfdae7','#52627b'],
]
function avatar(seat) {
  const cat = `<svg aria-hidden="true" class="avatar" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 26 24" shape-rendering="crispEdges">
  <path fill="#17213d" d="M3 2h4v1h2v2h8V3h2V2h4v2h1v8h1v7h-2v2h-3v1H6v-1H3v-2H1v-7h1V4h1z"/>
  <path fill="#ff9a32" d="M4 4h2v1h2v2h10V5h2V4h2v9h1v5h-2v1h-2v1H7v-1H5v-1H3v-5h1z"/>
  <path fill="#ffc555" d="M6 8h13v1h2v2h-1v4H5v-3H4v-2h2z"/>
  <path fill="#ff8273" d="M5 6h1v1h1v1H5zm16 0h-1v1h-1v1h2z"/>
  <path fill="#db5a28" d="M9 7h2v2H9zm3 0h2v3h-2zm3 0h2v2h-2zM3 13h3v1H3zm0 2h2v1H3zm17-2h3v1h-3zm1 2h2v1h-2z"/>
  <path fill="#fff5d7" d="M11 13h4v2h3v1h3v3h-2v1H7v-1H5v-3h3v-1h3z"/>
  <path fill="#15213e" d="M7 12h2v3H7zm10 0h2v3h-2zm-5 3h2v2h-2zm-2 2h2v1h-2zm4 0h2v1h-2z"/>
  <path fill="#fc8b76" d="M5 15h3v1H5zm13 0h3v1h-3z"/>
</svg>`
  return palette[seat].reduce((svg,tint,i) => svg.replace(palette[0][i], tint), cat)
}

const pips = {
  heart:'M12 22 3 13C-4 5 7-3 12 5 17-3 28 5 21 13Z',
  spade:'M12 1 3 10C-3 17 5 23 11 17L8 23H16L13 17C19 23 27 17 21 10Z',
  club:'M9 10A5 5 0 1 1 15 10 5.5 5.5 0 1 1 13 17L16 23H8L11 17A5.5 5.5 0 1 1 9 10',
  diamond:'M12 0 21 12 12 24 3 12Z',
}
function pip(suit) {
  return '<svg aria-hidden="true" viewBox="0 0 24 24"><path fill="currentColor" d="'+pips[suit]+'"/></svg>'
}
function face(c) {
  const corner = '<span class="corner">'+rank(c.rank)+pip(c.suit)+'</span>'
  const crown = c.rank > 10 ? '<svg class="crown" aria-hidden="true" viewBox="0 0 18 12"><path fill="#ffcb49" stroke="#19213e" stroke-width="1.2" d="M1 2l5 3 3-4 3 4 5-3-2 9H3ZM3 8h12"/></svg>' : ''
  return '<span class="face '+color(c)+'">'+corner+'<span class="center">'+crown+pip(c.suit)+'</span>'+corner+'</span>'
}
function stack(cards) {
  return '<div class="stack" aria-label="'+cards.map(cardName).join(' ')+'">'+cards.map(face).join('')+'</div>'
}
function button(action, label, kind='', disabled=false) {
  return '<button class="btn '+kind+'" data-action="'+action+'"'+(disabled?' disabled':'')+'>'+label+'</button>'
}

// Pointer capture keeps a single drag in the hand. A drag never submits a play.
let drag = null
let selected = 0
let hintIndex = 0
function select(mask) {
  if (mask !== selected && (mask || drag)) window.kbaoSound?.pick()
  selected = mask
  Array.from($('hand').children).forEach((el,i) => {
    el.setAttribute('aria-pressed', String(Boolean(mask & (1<<i))))
  })
  updateActions()
}
function showHand(deal) {
  const key = state.hand.map(cardKey).join(',')
  if (!deal && $('hand').dataset.key === key) return
  drag = null
  selected = hintIndex = 0
  $('hand').dataset.key = key
  $('hand').dataset.count = String(state.hand.length)
  $('hand').innerHTML = state.hand.map((c,i) => '<button class="playing-card '+(deal?'deal':'')+'" style="--i:'+i+'" aria-label="'+cardName(c)+'" aria-pressed="false">'+face(c)+'</button>').join('')
}
function dragTo(x) {
  const els = Array.from($('hand').children)
  let i = els.length - 1
  while (i > 0 && els[i].getBoundingClientRect().left > x) i--
  const start = Math.min(i,drag.index)
  const mask = ((1 << (Math.abs(i-drag.index)+1))-1) << start
  select(drag.initial & (1<<drag.index) ? drag.initial & ~mask : drag.initial | mask)
}
$('hand').addEventListener('pointerdown', event => {
  const button = event.target.closest('button')
  if (!button || !event.isPrimary || event.button !== 0 || state.phase !== 'playing' || busy) return
  drag = {index:Array.from($('hand').children).indexOf(button), initial:selected}
  $('hand').setPointerCapture(event.pointerId)
  dragTo(event.clientX)
})
$('hand').addEventListener('pointermove', event => {
  if (drag && event.isPrimary) dragTo(event.clientX)
})
$('hand').addEventListener('pointercancel', () => {
  if (drag) select(drag.initial)
  drag = null
})
$('hand').addEventListener('lostpointercapture', () => { drag = null })
$('hand').addEventListener('click', event => {
  const button = event.target.closest('button')
  if (button && event.detail === 0 && state.phase === 'playing' && !busy) {
    select(selected ^ (1 << Array.from($('hand').children).indexOf(button)))
  }
})
