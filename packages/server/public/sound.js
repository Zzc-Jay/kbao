'use strict'

// One loop and a mono cue sheet. All times are seconds in table.wav.
window.kbaoSound = (() => {
  const cues = {
    //        start, length, relative volume
    deal:   [0,    .96,  .91],
    play:   [1.01, .17,  .67],
    swap:   [1.23, .40,  .76],
    select: [1.68, .22,  .55],
    pass:   [1.95, .21,  .34],
    turn:   [2.21, .52,  .68],
    charge: [2.78, .76,  .68],
    bomb:   [3.59, .48,  .84],
    win:    [4.12, 1.07, .74],
    lose:   [5.24, 1.33, .66],
  }
  const byId = id => document.getElementById(id)
  const panel = byId('soundSettings')
  const openers = document.querySelectorAll('.sound-open')
  const storageKey = 'kbao-sound-v1'
  const AudioEngine = window.AudioContext || window.webkitAudioContext
  const channels = ['music', 'fx']
  const files = {music:'/audio/riverside.mp3', fx:'/audio/table.wav'}
  const level = {music:22, fx:72}
  const enabled = {music:true, fx:true}
  const gain = {}
  const pending = {}
  const playing = new Set()
  const failed = new Set()
  let context, loop, effects, turnTimer, previousPick = -Infinity
  let activated = false
  let beforeMute = {music:true, fx:true}
  let sequence = 0

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey))
    if (saved?.beforeMute?.music || saved?.beforeMute?.fx) {
      beforeMute = {music:!!saved.beforeMute.music, fx:!!saved.beforeMute.fx}
    }
    for (const key of channels) {
      const value = saved?.level?.[key]
      if (Number.isInteger(value) && value > 0 && value <= 100) level[key] = value
      if (typeof saved?.enabled?.[key] === 'boolean') enabled[key] = saved.enabled[key]
    }
  } catch {}

  const muted = () => !enabled.music && !enabled.fx
  function display() {
    for (const key of channels) {
      const volume = enabled[key] ? level[key] : 0
      byId(key+'Switch').setAttribute('aria-checked', String(enabled[key]))
      byId(key+'Volume').value = volume
      byId(key+'Volume').setAttribute('aria-valuetext', volume+'%')
      byId(key+'Level').value = volume+'%'
    }
    const off = muted()
    for (const el of openers) {
      el.querySelector('use').setAttribute('href',off ? '#i-silent' : '#i-volume')
      el.title = off ? '声音设置（已静音）' : '声音设置'
    }
    byId('muteAll').querySelector('span').textContent = off ? '恢复声音' : '全部静音'
    byId('muteAll').querySelector('use').setAttribute('href',off ? '#i-volume' : '#i-silent')
  }
  function notice(message) {
    byId('audioNotice').textContent = message
    byId('audioNotice').hidden = !message
  }
  function setGain(key) {
    const value = enabled[key] ? level[key] / 100 * (key === 'music' ? .64 : .76) : 0
    gain[key].gain.setTargetAtTime(value,context.currentTime,.018)
  }
  function load(key) {
    if (pending[key]) return pending[key]
    pending[key] = fetch(files[key]).then(response => {
      if (!response.ok) throw new Error('audio')
      return response.arrayBuffer()
    }).then(data => context.decodeAudioData(data)).then(buffer => {
      if (key === 'fx') effects = buffer
      else {
        loop = context.createBufferSource()
        loop.buffer = buffer
        loop.loop = true
        loop.connect(gain.music)
        loop.start()
      }
      failed.delete(key)
      if (!failed.size) notice('')
    }).catch(() => {
      delete pending[key]
      failed.add(key)
      notice('声音加载失败，重新开启对应开关可重试。')
    })
    return pending[key]
  }
  function clearEffects() {
    sequence++
    clearTimeout(turnTimer)
    for (const source of playing) source.stop()
    playing.clear()
  }
  function pause() {
    clearEffects()
    if (context && context.state !== 'closed') context.suspend().catch(() => {})
  }
  function start() {
    if (document.hidden || muted() || !activated) return
    if (!AudioEngine) return notice('当前浏览器不支持游戏声音。')
    try {
      if (!context) {
        context = new AudioEngine()
        for (const key of channels) {
          gain[key] = context.createGain()
          gain[key].gain.value = 0
          gain[key].connect(context.destination)
          setGain(key)
        }
      }
      if (context.state !== 'running') context.resume().catch(() => {})
      if (enabled.fx && !effects && !failed.has('fx')) load('fx')
      if (enabled.music && !loop && !failed.has('music')) load('music')
    } catch {
      notice('暂时无法开启声音，仍可继续游戏。')
    }
  }
  // Unlock from a real input event. Returning to this tab resumes the same loop.
  function activate(event) {
    if (!event.isTrusted || (event.type === 'keydown' && event.key === 'Tab')) return
    activated = true
    if (!context || context.state !== 'running') start()
  }
  for (const type of ['pointerdown','pointerup','keydown','click']) {
    document.addEventListener(type,activate,{capture:true,passive:true})
  }
  document.addEventListener('visibilitychange',() => document.hidden ? pause() : start())
  window.addEventListener('pagehide',pause)
  window.addEventListener('pageshow',start)

  function update() {
    display()
    try { localStorage.setItem(storageKey,JSON.stringify({level,enabled,beforeMute})) } catch {}
    if (!enabled.fx) clearEffects()
    if (muted()) return pause()
    start()
    if (context && gain.music && gain.fx) channels.forEach(setGain)
  }
  function play(name, rate=1, delay=0) {
    if (!effects || !enabled.fx || document.hidden || context.state !== 'running') return
    const [offset, duration, strength] = cues[name]
    const source = context.createBufferSource()
    source.buffer = effects
    source.playbackRate.value = rate
    const volume = context.createGain()
    volume.gain.value = strength
    source.connect(volume).connect(gain.fx)
    playing.add(source)
    source.onended = () => {
      playing.delete(source)
      source.disconnect()
      volume.disconnect()
    }
    source.start(context.currentTime + delay,offset,duration)
  }
  function pick() {
    if (performance.now()-previousPick < 65) return
    previousPick = performance.now()
    play('select')
  }
  function preview() {
    if (enabled.fx) play('turn')
  }
  for (const el of openers) el.onclick = () => panel.showModal()
  byId('closeSound').onclick = () => panel.close()
  for (const key of channels) {
    const slider = byId(key+'Volume')
    byId(key+'Switch').onclick = () => {
      enabled[key] = !enabled[key]
      failed.delete(key)
      update()
      if (key === 'fx') preview()
    }
    slider.oninput = () => {
      const value = Number(slider.value)
      enabled[key] = value > 0
      if (value) level[key] = value
      update()
    }
    if (key === 'fx') slider.onchange = preview
  }
  byId('muteAll').onclick = () => {
    if (muted()) Object.assign(enabled,beforeMute)
    else {
      beforeMute = {...enabled}
      enabled.music = enabled.fx = false
    }
    failed.clear()
    update()
    preview()
  }
  document.addEventListener('change',e => {
    if (e.target.matches('#setup input[type=radio]')) pick()
  })
  document.addEventListener('click',e => {
    if (e.target.closest('.pick, .tabs button, #random')) pick()
  })

  // Only react to a new deal, a committed action or a new settlement.
  // Room occupancy and ready-state broadcasts must be silent.
  function transition(last, next) {
    if (!next.phase) return clearEffects()
    if (document.hidden || !enabled.fx || !activated) return
    const deal = (!last?.phase || last.phase === 'settlement') && next.phase !== 'settlement'
    const settled = next.phase === 'settlement' && last?.phase !== 'settlement'
    const move = !deal && next.moves.length > (last?.moves?.length || 0) ? next.moves.at(-1) : null
    if (!deal && !move && !settled) return
    const action = ++sequence
    clearTimeout(turnTimer)
    if (deal) {
      if (!effects && pending.fx) {
        const time = performance.now()
        pending.fx.then(() => {
          if (sequence === action && performance.now()-time < 450) play('deal')
        })
      } else play('deal')
    }
    if (move) {
      switch (move.action) {
        case '冲': play('charge'); break
        case '要牌': play('swap'); break
        case '出牌':
          play(['triple','quadruple'].includes(next.lastPlay?.type) ? 'bomb' : 'play',
            move.cards.length === 1 ? 1 : .92)
          break
        default: play('pass',.88)
      }
    }
    if (settled) {
      play(next.history.at(-1).payouts[next.seat] > 0 ? 'win' : 'lose',1,.23)
    } else if (next.seat === next.currentTurn && (deal || last?.currentTurn !== next.seat)) {
      turnTimer = setTimeout(() => play('turn'),deal ? 680 : 180)
    }
  }
  display()
  return {pick,transition,clearEffects}
})()
