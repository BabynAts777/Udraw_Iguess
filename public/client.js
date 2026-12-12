// 网页这边只负责显示和把操作发给服务器。
// 答案、计分、谁能看画，都由服务器决定。
// 画笔坐标用 0 到 1 的比例，手机屏幕不一样也能对齐。

const COLORS = ['#111111', '#e23d3d', '#f08c00', '#e0b400', '#2ea44f', '#2f6fed', '#8a4bdb', '#8b5a2b'];
const socket = io();

let game = null;
let overlayKey = '';
let picture = [];
let tool = { color: COLORS[0], width: 0.012, eraser: false };
let currentStroke = '';
let activePointer = null;
let lastPoint = null;

const board = document.getElementById('board');
const ctx = board.getContext('2d');
const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');

function getToken() {
  let token = sessionStorage.getItem('draw-token');
  if (!token || !/^[a-z0-9]{8,40}$/.test(token)) {
    token = (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2))
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 32);
    sessionStorage.setItem('draw-token', token);
  }
  return token;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

let toastTimer = 0;
function toast(text) {
  const box = document.getElementById('toast');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 2400);
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast('已复制 ' + text)).catch(() => toast(text));
    return;
  }
  toast(text);
}

function showLobby() {
  game = null;
  overlayKey = '';
  picture = [];
  document.getElementById('lobby').hidden = false;
  document.getElementById('room').hidden = true;
  document.body.classList.remove('in-room', 'revealing');
}

function showRoom() {
  document.getElementById('lobby').hidden = true;
  document.getElementById('room').hidden = false;
  document.body.classList.add('in-room');
}

function blanks(count) {
  const n = Number(count) || 0;
  if (!n) return '';
  return Array.from({ length: n }, () => '＿').join('');
}

function drawerName(state) {
  const drawer = state.players.find((player) => player.id === state.drawerId);
  return drawer ? drawer.name : '画手';
}

function me(state) {
  return state.players.find((player) => player.id === state.youId) || null;
}

function paintTimer(state) {
  const timer = document.getElementById('timer');
  const timed = ['choosing', 'drawing', 'chainGuess', 'chainDraw'].includes(state.phase);
  if (!timed) {
    timer.textContent = '—';
    timer.classList.remove('warn');
    return;
  }
  timer.textContent = String(state.timeLeft);
  const drawing = state.phase === 'drawing' || state.phase === 'chainDraw';
  timer.classList.toggle('warn', drawing && state.timeLeft <= 10);
}

function statusText(state) {
  const stepNo = (state.chainIndex || 0) + 1;
  const stepTotal = state.chainLength || 0;
  if (state.mode === 'chain') {
    if (state.phase === 'chainReveal') return '揭晓了，给每张图投符合或不符合';
    if (state.youAreUp && state.phase === 'chainGuess' && state.chainIndex === 0) {
      return '选一个好玩的词，或自己想一个';
    }
    if (state.youAreUp && state.phase === 'chainGuess') {
      return '看这张图，写下你觉得它是什么 · 第 ' + stepNo + '/' + stepTotal + ' 棒';
    }
    if (state.canDraw && state.yourWord) {
      return '请画出「' + state.yourWord + '」 · 第 ' + stepNo + '/' + stepTotal + ' 棒';
    }
    if (state.watching) return drawerName(state) + ' 正在画，可以评论，别剧透';
    if (state.waiting) return '还没轮到你，先别偷看';
    return '揭露模式';
  }
  if (state.phase === 'choosing' && state.youAreUp) {
    return '选一个词来画 · 第 ' + state.turnNumber + '/' + state.totalTurns + ' 轮';
  }
  if (state.phase === 'choosing') return drawerName(state) + ' 正在选词';
  if (state.phase === 'drawing' && state.yourWord) return '请画出「' + state.yourWord + '」';
  if (state.phase === 'drawing') return '猜一猜 ' + blanks(state.wordLength);
  if (state.phase === 'reveal') return state.revealAnswer ? '答案是「' + state.revealAnswer + '」' : '本轮结束';
  if (state.phase === 'finished') return '本局结束';
  return '等人齐，选好模式再开始';
}

function paintPlayers(state) {
  const box = document.getElementById('players');
  box.replaceChildren();
  for (const player of state.players) {
    const chip = document.createElement('div');
    chip.className = 'chip';
    if (player.id === state.youId) chip.classList.add('me');
    if (player.drawer) chip.classList.add('drawer');
    if (!player.connected) chip.classList.add('off');
    let label = player.name;
    if (player.drawer) label = '画 ' + label;
    if (player.id === state.youId) label += '·我';
    if (!player.connected) label += ' 离线';
    const name = document.createElement('span');
    name.textContent = label;
    chip.append(name);
    if (state.mode === 'classic') {
      const score = document.createElement('b');
      score.textContent = String(player.score);
      chip.append(score);
    }
    if (player.guessed && state.phase === 'drawing') chip.append(el('span', '', '✓'));
    box.append(chip);
  }
}

function paintComposer(state) {
  const self = me(state);
  const guessingChain = state.mode === 'chain' && state.phase === 'chainGuess' && state.youAreUp && state.chainIndex > 0;
  if (guessingChain) {
    chatInput.placeholder = '你觉得这是什么';
    sendBtn.textContent = '确定';
    return;
  }
  sendBtn.textContent = '发送';
  if (state.mode === 'chain' && state.phase !== 'chainReveal') {
    chatInput.placeholder = '可以评论，别剧透';
    return;
  }
  if (state.phase === 'drawing' && state.yourWord) {
    chatInput.placeholder = '可以聊天，不能发答案';
    return;
  }
  if (state.phase === 'drawing' && self && self.guessed) {
    chatInput.placeholder = '已猜对，别把答案打出来';
    return;
  }
  if (state.phase === 'drawing') {
    chatInput.placeholder = '输入你的猜测';
    return;
  }
  chatInput.placeholder = '说点什么';
}

function renderMessage(message) {
  const li = document.createElement('li');
  if (message.type === 'system') {
    li.className = 'system';
    li.textContent = message.text;
    return li;
  }
  li.className = message.type === 'correct' ? 'correct' : 'chat-line';
  const name = document.createElement('b');
  name.textContent = message.name;
  const body = document.createElement('span');
  if (message.type === 'correct') body.className = 'stars';
  body.textContent = message.text;
  li.append(name, body);
  if (message.type === 'correct') li.append(el('em', '', '猜对了'));
  return li;
}

function paintMessages(messages) {
  const box = document.getElementById('messages');
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.replaceChildren();
  for (const message of messages || []) box.append(renderMessage(message));
  if (stick) box.scrollTop = box.scrollHeight;
}

function summarizeAwards(awards) {
  const map = new Map();
  for (const award of awards || []) {
    const key = award.role + ':' + award.name;
    const prev = map.get(key) || { name: award.name, role: award.role, points: 0 };
    prev.points += award.points;
    map.set(key, prev);
  }
  return [...map.values()].map((award) => {
    const role = award.role === 'draw' ? '画画' : '猜对';
    return award.name + ' ' + role + ' +' + award.points;
  });
}

function overlayKeyFor(state) {
  if (state.phase === 'choosing' && state.youAreUp) return 'choose:' + state.wordChoices.join('|');
  if (state.phase === 'choosing') return 'waitchoose:' + state.drawerId;
  if (state.phase === 'reveal') return 'reveal:' + state.revealAnswer;
  if (state.phase === 'finished') return 'finished:' + state.players.map((player) => player.name + player.score).join(',');
  if (state.phase === 'chainGuess' && state.youAreUp && state.chainIndex === 0) {
    return 'chainword:' + state.wordChoices.join('|');
  }
  if (state.waiting) return 'waiting:' + state.phase + ':' + state.chainIndex;
  if (state.phase === 'chainGuess' && !state.youAreUp) return 'chainwait:' + state.chainIndex;
  return 'none';
}

function fillWordButtons(overlay, words) {
  for (const word of words) {
    const button = el('button', 'word-btn', word);
    button.type = 'button';
    button.addEventListener('click', () => socket.emit('pickWord', { word }));
    overlay.append(button);
  }
}

function renderOverlay(state) {
  const overlay = document.getElementById('overlay');
  const key = overlayKeyFor(state);
  if (key === 'none') {
    overlay.hidden = true;
    if (overlayKey !== 'none') overlay.replaceChildren();
    overlayKey = 'none';
    return;
  }
  if (key === overlayKey) {
    overlay.hidden = false;
    return;
  }
  overlayKey = key;
  overlay.hidden = false;
  overlay.replaceChildren();

  if (state.phase === 'choosing' && state.youAreUp) {
    overlay.append(el('p', 'tip', '选一个词来画'));
    fillWordButtons(overlay, state.wordChoices);
    overlay.append(el('p', 'tip', '超时会自动选一个'));
    return;
  }
  if (state.phase === 'choosing') {
    overlay.append(el('p', 'tip', drawerName(state) + ' 正在选词'));
    return;
  }
  if (state.phase === 'reveal') {
    overlay.append(el('p', 'tip', '答案'));
    overlay.append(el('p', 'big-word', state.revealAnswer || ''));
    for (const line of summarizeAwards(state.roundAwards)) overlay.append(el('p', 'award', line));
    overlay.append(el('p', 'tip', '马上换下一位'));
    return;
  }
  if (state.phase === 'finished') {
    overlay.append(el('p', 'tip', '最终排名'));
    for (const row of state.ranking) {
      overlay.append(el('p', 'rank', row.rank + '. ' + row.name + '  ' + row.score + ' 分'));
    }
    const again = el('button', 'primary', state.youId === state.hostId ? '再来一局' : '等待房主再开一局');
    again.type = 'button';
    again.disabled = state.youId !== state.hostId;
    if (state.youId === state.hostId) again.addEventListener('click', () => socket.emit('startGame'));
    overlay.append(again);
    if (state.youId === state.hostId) {
      const back = el('button', 'ghost', '回房间换模式');
      back.type = 'button';
      back.addEventListener('click', () => socket.emit('backToLobby'));
      overlay.append(back);
    }
    return;
  }
  if (state.phase === 'chainGuess' && state.youAreUp && state.chainIndex === 0) {
    overlay.append(el('p', 'tip', '选一个好玩的，或自己想'));
    fillWordButtons(overlay, state.wordChoices);
    const custom = document.createElement('input');
    custom.className = 'custom-word';
    custom.placeholder = '自己想一个词';
    custom.maxLength = 12;
    const useCustom = el('button', 'ghost', '就用这个');
    useCustom.type = 'button';
    useCustom.addEventListener('click', () => socket.emit('pickWord', { custom: custom.value }));
    custom.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') socket.emit('pickWord', { custom: custom.value });
    });
    overlay.append(custom, useCustom);
    return;
  }
  if (state.waiting || (state.phase === 'chainGuess' && !state.youAreUp)) {
    overlay.append(el('p', 'big-word', '别偷看'));
    overlay.append(el('p', 'tip', statusText(state)));
  }
}

function stepTitle(item, index) {
  if (index === 0) return '第 1 棒 · ' + item.name + ' 出的题';
  if (!item.drew) return '最后 · ' + item.name + ' 看成';
  return '第 ' + (index + 1) + ' 棒 · ' + item.name + ' 照着自己猜的词画';
}

function paintMini(canvas, strokes) {
  const width = canvas.clientWidth || 300;
  const height = canvas.clientHeight || 160;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  const context = canvas.getContext('2d');
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOps(context, width, height, strokes);
}

function renderStory(state) {
  const story = document.getElementById('story');
  const scroll = story.scrollTop;
  story.replaceChildren();
  state.story.forEach((item, index) => {
    const card = el('article', 'card-step');
    card.append(el('p', 'step-title', stepTitle(item, index)));
    card.append(el('p', 'step-word', item.word || '（空白）'));
    if (item.drew) {
      const canvas = document.createElement('canvas');
      canvas.className = 'mini-board';
      card.append(canvas);
      const row = el('div', 'vote-row');
      const yes = el('button', 'vote yes' + (item.mine === 'yes' ? ' on' : ''), '✓ 符合');
      const no = el('button', 'vote no' + (item.mine === 'no' ? ' on' : ''), '✗ 不符合');
      yes.type = 'button';
      no.type = 'button';
      yes.addEventListener('click', () => socket.emit('vote', { step: item.index, choice: 'yes' }));
      no.addEventListener('click', () => socket.emit('vote', { step: item.index, choice: 'no' }));
      row.append(yes, no);
      card.append(row, el('p', 'counts', '符合 ' + item.yes + ' · 不符合 ' + item.no));
      requestAnimationFrame(() => requestAnimationFrame(() => paintMini(canvas, item.strokes)));
    } else {
      card.append(el('p', 'hint', '这是最后的猜测，没有画，不用投票'));
    }
    story.append(card);
  });
  if (state.youId === state.hostId) {
    const again = el('button', 'primary', '再来一局');
    again.type = 'button';
    again.addEventListener('click', () => socket.emit('startGame'));
    const back = el('button', 'ghost', '回房间换模式');
    back.type = 'button';
    back.addEventListener('click', () => socket.emit('backToLobby'));
    story.append(again, back);
  } else {
    story.append(el('p', 'hint', '看完可以让房主再开一局'));
  }
  story.scrollTop = scroll;
}

function paintWait(state) {
  document.getElementById('waitCode').textContent = state.code;
  document.getElementById('waitUrl').textContent = '朋友先打开 ' + location.origin;
  const box = document.getElementById('waitPlayers');
  box.replaceChildren();
  for (const player of state.players) {
    let label = player.name;
    if (player.id === state.hostId) label += ' · 房主';
    if (player.id === state.youId) label += ' · 我';
    if (!player.connected) label += ' · 离线';
    box.append(el('span', '', label));
  }
  document.getElementById('modeClassic').classList.toggle('on', state.mode !== 'chain');
  document.getElementById('modeChain').classList.toggle('on', state.mode === 'chain');
  const online = state.players.filter((player) => player.connected).length;
  const start = document.getElementById('startBtn');
  const host = state.youId === state.hostId;
  start.disabled = !host || online < 2;
  if (!host) start.textContent = '等待房主开始';
  else if (online < 2) start.textContent = '至少 2 人才能开始';
  else start.textContent = '开始游戏';
  document.getElementById('waitHint').textContent = online + ' / 6 人。把房间码告诉已经打开这个网址的朋友。';
}

function render(state) {
  showRoom();
  document.getElementById('modeBadge').textContent = state.mode === 'chain' ? '揭露' : '经典';
  document.getElementById('roomCode').textContent = state.code;
  paintTimer(state);
  const waitingRoom = state.phase === 'lobby';
  document.getElementById('wait').hidden = !waitingRoom;
  document.getElementById('play').hidden = waitingRoom;
  document.body.classList.toggle('revealing', state.phase === 'chainReveal');
  if (waitingRoom) {
    paintWait(state);
    return;
  }
  paintPlayers(state);
  document.getElementById('status').textContent = statusText(state);
  paintComposer(state);
  paintMessages(state.messages);
  const revealing = state.phase === 'chainReveal';
  document.getElementById('story').hidden = !revealing;
  document.getElementById('stage').hidden = revealing;
  if (revealing) renderStory(state);
  else renderOverlay(state);
  const showTools = state.phase === 'drawing' || state.phase === 'chainDraw';
  const tools = document.getElementById('tools');
  tools.hidden = !showTools;
  tools.classList.toggle('locked', !state.canDraw);
  document.getElementById('doneBtn').hidden = !(state.mode === 'chain' && state.canDraw);
  if (!state.canDraw) {
    currentStroke = '';
    activePointer = null;
  }
  requestAnimationFrame(fitCanvas);
}

function compileStrokes(ops) {
  const strokes = [];
  const byId = new Map();
  for (const op of ops || []) {
    if (op.kind === 'clear') {
      strokes.length = 0;
      byId.clear();
      continue;
    }
    if (op.kind === 'start') {
      const stroke = {
        color: op.color || '#111111',
        width: op.width || 0.012,
        eraser: !!op.eraser,
        points: [{ x: op.x, y: op.y }],
      };
      strokes.push(stroke);
      byId.set(op.id, stroke);
    } else if (op.kind === 'move') {
      const stroke = byId.get(op.id);
      if (stroke) stroke.points.push({ x: op.x, y: op.y });
    }
  }
  return strokes;
}

function drawOps(context, width, height, ops) {
  context.clearRect(0, 0, width, height);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const stroke of compileStrokes(ops)) {
    if (!stroke.points.length) continue;
    context.save();
    context.globalCompositeOperation = stroke.eraser ? 'destination-out' : 'source-over';
    context.strokeStyle = stroke.color;
    context.lineWidth = Math.max(2, stroke.width * Math.min(width, height));
    context.beginPath();
    const first = stroke.points[0];
    context.moveTo(first.x * width, first.y * height);
    if (stroke.points.length === 1) context.lineTo(first.x * width + 0.2, first.y * height + 0.2);
    else {
      for (let i = 1; i < stroke.points.length; i += 1) {
        context.lineTo(stroke.points[i].x * width, stroke.points[i].y * height);
      }
    }
    context.stroke();
    context.restore();
  }
}

function fitCanvas() {
  if (document.getElementById('stage').hidden) return;
  const rect = board.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(1, Math.round(rect.width * dpr));
  const height = Math.max(1, Math.round(rect.height * dpr));
  if (board.width !== width || board.height !== height) {
    board.width = width;
    board.height = height;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOps(ctx, rect.width, rect.height, picture);
}

function resetPicture(ops) {
  picture = (ops || []).slice();
  fitCanvas();
}

function applyOp(op) {
  if (op.kind === 'clear') picture = [];
  else picture.push(op);
  fitCanvas();
}

function emitDraw(op) {
  applyOp(op);
  socket.emit('draw', op);
}

function pointOf(event) {
  const rect = board.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  return {
    x: Math.min(1, Math.max(0, x)),
    y: Math.min(1, Math.max(0, y)),
  };
}

function canDrawNow() {
  return !!(game && game.canDraw);
}

board.addEventListener('pointerdown', (event) => {
  if (!canDrawNow() || !event.isPrimary) return;
  event.preventDefault();
  board.setPointerCapture(event.pointerId);
  activePointer = event.pointerId;
  const point = pointOf(event);
  lastPoint = point;
  currentStroke = Math.random().toString(36).slice(2, 10);
  emitDraw({
    kind: 'start',
    id: currentStroke,
    x: point.x,
    y: point.y,
    color: tool.color,
    width: tool.eraser ? 0.045 : tool.width,
    eraser: tool.eraser,
  });
}, { passive: false });

board.addEventListener('pointermove', (event) => {
  if (!currentStroke || event.pointerId !== activePointer) return;
  if (!canDrawNow()) {
    currentStroke = '';
    return;
  }
  event.preventDefault();
  const point = pointOf(event);
  if (lastPoint && Math.hypot(point.x - lastPoint.x, point.y - lastPoint.y) < 0.004) return;
  lastPoint = point;
  emitDraw({ kind: 'move', id: currentStroke, x: point.x, y: point.y });
}, { passive: false });

function stopStroke(event) {
  if (event.pointerId !== activePointer) return;
  currentStroke = '';
  activePointer = null;
  lastPoint = null;
}

board.addEventListener('pointerup', stopStroke);
board.addEventListener('pointercancel', stopStroke);
board.addEventListener('contextmenu', (event) => event.preventDefault());

function paintToolState() {
  document.querySelectorAll('.swatch').forEach((button) => {
    button.classList.toggle('on', !tool.eraser && button.dataset.color === tool.color);
  });
  document.querySelectorAll('[data-size]').forEach((button) => {
    button.classList.toggle('on', !tool.eraser && Number(button.dataset.size) === tool.width);
  });
  document.getElementById('eraserBtn').classList.toggle('on', tool.eraser);
}

function setupTools() {
  const colors = document.getElementById('colors');
  for (const color of COLORS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.style.background = color;
    button.dataset.color = color;
    button.setAttribute('aria-label', '颜色');
    button.addEventListener('click', () => {
      tool.color = color;
      tool.eraser = false;
      paintToolState();
    });
    colors.append(button);
  }
  document.querySelectorAll('[data-size]').forEach((button) => {
    button.addEventListener('click', () => {
      tool.width = Number(button.dataset.size);
      tool.eraser = false;
      paintToolState();
    });
  });
  document.getElementById('eraserBtn').addEventListener('click', () => {
    tool.eraser = true;
    paintToolState();
  });
  document.getElementById('clearBtn').addEventListener('click', () => {
    if (!canDrawNow()) return;
    emitDraw({ kind: 'clear' });
  });
  document.getElementById('doneBtn').addEventListener('click', () => {
    if (game && game.canDraw) socket.emit('finishTurn');
  });
  paintToolState();
}

document.getElementById('createBtn').addEventListener('click', () => {
  const name = document.getElementById('nick').value;
  localStorage.setItem('draw-nick', name);
  socket.emit('createRoom', { name, token: getToken() });
});

document.getElementById('joinBtn').addEventListener('click', () => {
  const name = document.getElementById('nick').value;
  const code = document.getElementById('codeInput').value;
  localStorage.setItem('draw-nick', name);
  socket.emit('joinRoom', { name, code, token: getToken() });
});

document.getElementById('nick').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') document.getElementById('createBtn').click();
});

document.getElementById('codeInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') document.getElementById('joinBtn').click();
});

document.getElementById('modeClassic').addEventListener('click', () => {
  socket.emit('setMode', { mode: 'classic' });
});

document.getElementById('modeChain').addEventListener('click', () => {
  socket.emit('setMode', { mode: 'chain' });
});

document.getElementById('startBtn').addEventListener('click', () => socket.emit('startGame'));
document.getElementById('leaveBtn').addEventListener('click', () => socket.emit('leaveRoom'));
document.getElementById('roomCode').addEventListener('click', () => {
  if (game) copyText(game.code);
});
document.getElementById('waitCode').addEventListener('click', () => {
  if (game) copyText(game.code);
});
document.getElementById('waitUrl').addEventListener('click', () => copyText(location.origin));

document.getElementById('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (!text || !game) return;
  const chainGuess = game.mode === 'chain' && game.phase === 'chainGuess' && game.youAreUp && game.chainIndex > 0;
  if (chainGuess) socket.emit('submitGuess', { text });
  else socket.emit('chat', { text });
  chatInput.value = '';
});

socket.on('state', (state) => {
  game = state;
  sessionStorage.setItem('draw-room', state.code);
  render(state);
});

socket.on('tick', (payload) => {
  if (!game) return;
  game.timeLeft = payload.timeLeft;
  paintTimer(game);
});

socket.on('canvas', (ops) => resetPicture(ops));

socket.on('draw', (op) => {
  if (game && game.waiting) return;
  applyOp(op);
});

socket.on('oops', (text) => toast(text));

socket.on('left', () => {
  sessionStorage.removeItem('draw-room');
  showLobby();
  toast('已离开房间');
});

socket.on('resumeFailed', () => {
  sessionStorage.removeItem('draw-room');
  showLobby();
  toast('没能回到房间，请重新加入');
});

socket.on('connect', () => {
  const code = sessionStorage.getItem('draw-room');
  if (code) socket.emit('resume', { token: getToken(), code });
});

socket.on('disconnect', () => {
  if (game) toast('连接中断，正在重连…');
});

document.getElementById('nick').value = localStorage.getItem('draw-nick') || '';
document.getElementById('waitUrl').textContent = '朋友先打开 ' + location.origin;
setupTools();
if (window.ResizeObserver) new ResizeObserver(() => fitCanvas()).observe(board);
