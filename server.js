// 你画我猜服务器
//
// 大家连的是同一个服务器，所以不同手机可以进同一个房间，
// 实时看到同一幅画、同一条聊天、同一个倒计时和分数。
//
// 两种模式：
// - classic 经典：一人画，其他人猜。猜对只显示星号。
// - chain   揭露：像传话。每人只看上一张图，猜一个词再画。
//   最后才揭晓，并为每张图投票「符合 / 不符合」。
//   下一个玩家在揭晓前看不到前面的词。

const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const WORDS = require('./words');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 6;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function readNumber(name, fallback, min) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

const DRAW_SECONDS = readNumber('DRAW_SECONDS', 90, 1);
const CHOOSE_SECONDS = readNumber('CHOOSE_SECONDS', 15, 1);
const GUESS_SECONDS = readNumber('GUESS_SECONDS', 25, 1);
const REVEAL_SECONDS = readNumber('REVEAL_SECONDS', 6, 1);
const LEAVE_GRACE_MS = readNumber('LEAVE_GRACE_MS', 15000, 0);

const rooms = new Map();
let io = null;

function normalize(text) {
  return String(text || '')
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。！？、,.!?'"“”‘’~～·\-—…]/g, '');
}

function containsAnswer(text, answer) {
  const word = normalize(answer);
  const guess = normalize(text);
  return word.length >= 2 && guess.includes(word);
}

function isCorrectGuess(text, answer) {
  const word = normalize(answer);
  let guess = normalize(text);
  if (!word || !guess) return false;
  if (guess === word) return true;
  guess = guess.replace(/^(我觉得是|应该是|大概是|是不是|就是|是)/, '');
  let previous = '';
  while (guess !== previous) {
    previous = guess;
    guess = guess.replace(/(吗|呢|吧|啊|呀|哦|喔|啦|了)$/, '');
  }
  return guess === word;
}

function cleanName(name) {
  const text = [...String(name || '').replace(/\s+/g, '')].slice(0, 8).join('');
  if (!text || !/^[\u4e00-\u9fffA-Za-z0-9_]+$/.test(text)) return '';
  return text;
}

function cleanToken(token) {
  const text = String(token || '');
  if (!/^[A-Za-z0-9]{8,40}$/.test(text)) return '';
  return text;
}

function cleanCode(code) {
  return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
}

function cleanChainWord(text) {
  const word = [...String(text || '').trim().replace(/\s+/g, '')].slice(0, 12).join('');
  if ([...word].length < 2) return '';
  if (!/^[\u4e00-\u9fffA-Za-z0-9]+$/.test(word)) return '';
  return word;
}

function makeCode() {
  let code = '';
  for (let i = 0; i < 4; i += 1) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  if (rooms.has(code)) return makeCode();
  return code;
}

function createRoom() {
  const room = {
    code: makeCode(),
    hostId: '',
    players: [],
    mode: 'classic',
    phase: 'lobby',
    turnOrder: [],
    turnIndex: -1,
    drawerId: '',
    wordChoices: [],
    answer: null,
    usedWords: new Set(),
    timeLeft: 0,
    timer: null,
    revealTimer: null,
    messages: [],
    strokes: [],
    correctCount: 0,
    roundAwards: [],
    chain: [],
    chainIndex: 0,
    chainStep: '',
    votes: {},
  };
  rooms.set(room.code, room);
  return room;
}

function connectedPlayers(room) {
  return room.players.filter((player) => player.connected);
}

function currentStep(room) {
  return room.chain[room.chainIndex] || null;
}

function activeDrawerId(room) {
  if (room.mode === 'chain') {
    if (room.phase === 'chainGuess' || room.phase === 'chainDraw') {
      const step = currentStep(room);
      return step ? step.playerId : '';
    }
    return '';
  }
  if (room.phase === 'choosing' || room.phase === 'drawing' || room.phase === 'reveal') {
    return room.drawerId || '';
  }
  return '';
}

// 揭露模式里，谁可以看「正在画的这一张」。
// 后面还没轮到的人不能看，否则链条就泄题了。
function canWatchChain(room, playerId) {
  if (room.phase !== 'chainDraw') return false;
  const step = currentStep(room);
  if (!step) return false;
  if (step.playerId === playerId) return true;
  const myIndex = room.chain.findIndex((item) => item.playerId === playerId);
  if (myIndex === -1) return true;
  return myIndex < room.chainIndex;
}

function addMessage(room, message) {
  room.messages.push({
    type: message.type,
    name: message.name || '',
    text: message.text || '',
  });
  if (room.messages.length > 80) room.messages.shift();
}

function clearTimers(room) {
  if (room.timer) clearInterval(room.timer);
  if (room.revealTimer) clearTimeout(room.revealTimer);
  room.timer = null;
  room.revealTimer = null;
}

function emitTick(room) {
  if (!io) return;
  io.to(room.code).emit('tick', { timeLeft: room.timeLeft });
}

function startCountdown(room, seconds, onDone) {
  if (room.timer) clearInterval(room.timer);
  room.timeLeft = seconds;
  room.timer = setInterval(() => {
    room.timeLeft -= 1;
    if (room.timeLeft <= 0) {
      clearInterval(room.timer);
      room.timer = null;
      room.timeLeft = 0;
      emitTick(room);
      onDone();
      return;
    }
    emitTick(room);
  }, 1000);
}

function privateNotice(player, text) {
  if (!player || !player.socketId || !io) return;
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('oops', text);
}

function voteCounts(room, index) {
  const bag = room.votes[index] || {};
  let yes = 0;
  let no = 0;
  for (const choice of Object.values(bag)) {
    if (choice === 'yes') yes += 1;
    if (choice === 'no') no += 1;
  }
  return { yes, no };
}

function buildStory(room, playerId) {
  return room.chain.map((step, index) => {
    const counts = voteCounts(room, index);
    const mine = (room.votes[index] && room.votes[index][playerId]) || '';
    return {
      index,
      name: step.name,
      word: step.word,
      drew: step.drew,
      strokes: step.drew ? step.strokes : [],
      yes: counts.yes,
      no: counts.no,
      mine,
      canVote: step.drew,
    };
  });
}

function rankingOf(room) {
  return room.players
    .slice()
    .sort((a, b) => b.score - a.score)
    .map((player, index) => ({
      rank: index + 1,
      name: player.name,
      score: player.score,
      connected: player.connected,
    }));
}

function buildState(room, playerId) {
  const drawerId = activeDrawerId(room);
  const playingNow = ['choosing', 'drawing', 'chainGuess', 'chainDraw'].includes(room.phase);
  const youAreUp = !!drawerId && drawerId === playerId && playingNow;
  const canDraw = (room.mode !== 'chain' && room.phase === 'drawing' && playerId === room.drawerId)
    || (room.mode === 'chain' && room.phase === 'chainDraw' && playerId === drawerId);
  const watching = room.mode === 'chain'
    && room.phase === 'chainDraw'
    && playerId !== drawerId
    && canWatchChain(room, playerId);
  const seePrevious = room.mode === 'chain'
    && room.phase === 'chainGuess'
    && youAreUp
    && room.chainIndex > 0;
  const waiting = room.mode === 'chain'
    && (room.phase === 'chainGuess' || room.phase === 'chainDraw')
    && !youAreUp
    && !watching;

  let yourWord = '';
  if (room.mode === 'chain') {
    if (canDraw) {
      const step = currentStep(room);
      yourWord = step ? step.word : '';
    }
  } else if ((room.phase === 'drawing' || room.phase === 'reveal') && playerId === room.drawerId && room.answer) {
    yourWord = room.answer;
  }

  const showChoices = (room.phase === 'choosing' && playerId === room.drawerId)
    || (room.mode === 'chain' && room.phase === 'chainGuess' && room.chainIndex === 0 && playerId === drawerId);

  return {
    code: room.code,
    hostId: room.hostId,
    youId: playerId,
    mode: room.mode,
    phase: room.phase,
    players: room.players.map((player) => ({
      id: player.id,
      name: player.name,
      score: player.score,
      connected: player.connected,
      guessed: !!player.guessed,
      drawer: player.id === drawerId,
    })),
    drawerId,
    timeLeft: room.timeLeft,
    youAreUp,
    canDraw,
    watching,
    seePrevious,
    waiting,
    yourWord,
    wordChoices: showChoices ? room.wordChoices.slice() : [],
    wordLength: room.mode !== 'chain' && room.answer ? [...room.answer].length : 0,
    revealAnswer: room.mode !== 'chain' && room.phase === 'reveal' ? (room.answer || '') : '',
    turnNumber: room.turnIndex + 1,
    totalTurns: room.turnOrder.length,
    chainIndex: room.chainIndex,
    chainLength: room.chain.length,
    messages: room.messages,
    roundAwards: room.phase === 'reveal' ? room.roundAwards : [],
    ranking: room.phase === 'finished' ? rankingOf(room) : [],
    story: room.phase === 'chainReveal' ? buildStory(room, playerId) : [],
    maxPlayers: MAX_PLAYERS,
  };
}

function sendState(room) {
  if (!io) return;
  for (const player of room.players) {
    if (!player.socketId) continue;
    const socket = io.sockets.sockets.get(player.socketId);
    if (socket) socket.emit('state', buildState(room, player.id));
  }
}

function canvasFor(room, playerId) {
  if (room.mode !== 'chain') {
    if (room.phase === 'drawing' || room.phase === 'reveal') return room.strokes;
    return [];
  }
  if (room.phase === 'chainDraw' && canWatchChain(room, playerId)) {
    const step = currentStep(room);
    return step ? step.strokes : [];
  }
  if (room.phase === 'chainGuess' && room.chainIndex > 0) {
    const step = currentStep(room);
    if (step && step.playerId === playerId) return room.chain[room.chainIndex - 1].strokes;
  }
  return [];
}

function sendCanvasTo(player, room) {
  if (!player || !player.socketId || !io) return;
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('canvas', canvasFor(room, player.id));
}

function deliverCanvas(room) {
  for (const player of room.players) sendCanvasTo(player, room);
}

function pickThree(room) {
  let pool = WORDS.filter((word) => !room.usedWords.has(word));
  if (pool.length < 3) pool = WORDS.slice();
  const copy = pool.slice();
  const chosen = [];
  while (chosen.length < 3 && copy.length > 0) {
    const index = Math.floor(Math.random() * copy.length);
    chosen.push(copy.splice(index, 1)[0]);
  }
  return chosen;
}

function returnToLobby(room, text) {
  clearTimers(room);
  room.phase = 'lobby';
  room.drawerId = '';
  room.answer = null;
  room.wordChoices = [];
  room.strokes = [];
  room.chain = [];
  room.chainIndex = 0;
  room.chainStep = '';
  room.votes = {};
  room.timeLeft = 0;
  if (text) addMessage(room, { type: 'system', text });
  sendState(room);
}

function finishGame(room) {
  clearTimers(room);
  room.phase = 'finished';
  room.drawerId = '';
  room.wordChoices = [];
  room.answer = null;
  room.timeLeft = 0;
  addMessage(room, { type: 'system', text: '游戏结束，下面是排名' });
  sendState(room);
}

function advanceTurn(room) {
  clearTimers(room);
  let guard = 0;
  while (guard <= room.turnOrder.length) {
    guard += 1;
    room.turnIndex += 1;
    if (room.turnIndex >= room.turnOrder.length) {
      finishGame(room);
      return;
    }
    const drawer = room.players.find((player) => player.id === room.turnOrder[room.turnIndex] && player.connected);
    if (drawer) {
      beginChoose(room, drawer);
      return;
    }
    addMessage(room, { type: 'system', text: '有玩家不在，跳过这一轮' });
  }
  finishGame(room);
}

function beginChoose(room, drawer) {
  room.phase = 'choosing';
  room.drawerId = drawer.id;
  room.answer = null;
  room.wordChoices = pickThree(room);
  room.strokes = [];
  room.correctCount = 0;
  room.roundAwards = [];
  for (const player of room.players) player.guessed = false;
  addMessage(room, { type: 'system', text: '轮到 ' + drawer.name + ' 画画' });
  startCountdown(room, CHOOSE_SECONDS, () => {
    if (room.phase !== 'choosing') return;
    const word = room.wordChoices[0];
    if (!word) {
      advanceTurn(room);
      return;
    }
    beginDrawing(room, word);
  });
  sendState(room);
  deliverCanvas(room);
}

function beginDrawing(room, word) {
  if (room.phase !== 'choosing') return;
  room.phase = 'drawing';
  room.answer = word;
  room.usedWords.add(word);
  room.wordChoices = [];
  room.strokes = [];
  const drawer = room.players.find((player) => player.id === room.drawerId);
  addMessage(room, { type: 'system', text: (drawer ? drawer.name : '画手') + ' 开始画了，快来猜' });
  startCountdown(room, DRAW_SECONDS, () => {
    if (room.phase !== 'drawing') return;
    endRound(room, 'time');
  });
  sendState(room);
  deliverCanvas(room);
}

function endRound(room, reason) {
  if (room.phase !== 'drawing') return;
  if (room.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
  room.phase = 'reveal';
  room.timeLeft = 0;
  const answer = room.answer || '';
  let text = '本轮结束。答案是「' + answer + '」';
  if (reason === 'time') text = '时间到！答案是「' + answer + '」';
  if (reason === 'all') text = '全部猜对了！答案是「' + answer + '」';
  if (reason === 'leave') text = '画画的人离开了。答案是「' + answer + '」';
  addMessage(room, { type: 'system', text });
  sendState(room);
  room.revealTimer = setTimeout(() => {
    room.revealTimer = null;
    if (room.phase !== 'reveal') return;
    if (!rooms.get(room.code)) return;
    advanceTurn(room);
  }, REVEAL_SECONDS * 1000);
}

function allGuessersDone(room) {
  const others = room.players.filter((player) => player.id !== room.drawerId);
  return others.length > 0 && others.every((player) => player.guessed);
}

function awardCorrect(room, player) {
  const bases = [100, 80, 60, 40];
  const base = bases[Math.min(room.correctCount, bases.length - 1)];
  const bonus = Math.floor(room.timeLeft / 10) * 5;
  const points = base + bonus;
  player.score += points;
  player.guessed = true;
  room.correctCount += 1;
  room.roundAwards.push({ name: player.name, points, role: 'guess' });

  const drawer = room.players.find((item) => item.id === room.drawerId);
  if (drawer) {
    drawer.score += 25;
    room.roundAwards.push({ name: drawer.name, points: 25, role: 'draw' });
  }

  // 星号个数等于答案的字数。聊天记录里不保存答案原文。
  const stars = '*'.repeat([...room.answer].length);
  addMessage(room, { type: 'correct', name: player.name, text: stars });
}

function chainSecrets(room) {
  const secrets = [];
  for (const word of room.wordChoices) secrets.push(word);
  for (const step of room.chain) {
    if (step.word) secrets.push(step.word);
  }
  return secrets;
}

function textLeaksChain(room, text) {
  return chainSecrets(room).some((word) => containsAnswer(text, word));
}

function handleChat(room, player, raw) {
  const text = [...String(raw || '').trim()].slice(0, 40).join('');
  if (!text) return;

  if (room.mode === 'chain' && !['chainReveal', 'lobby', 'finished'].includes(room.phase)) {
    if (textLeaksChain(room, text)) {
      privateNotice(player, '这句话里有还不能说的词，没有发出去');
      return;
    }
    addMessage(room, { type: 'chat', name: player.name, text });
    sendState(room);
    return;
  }

  if (room.mode !== 'chain' && room.phase === 'choosing') {
    if (room.wordChoices.some((word) => containsAnswer(text, word))) {
      privateNotice(player, '选词时不能把候选词发到聊天里');
      return;
    }
  }

  const secret = room.mode !== 'chain' && room.phase === 'drawing' ? room.answer : '';
  const isDrawer = player.id === room.drawerId;
  const leaked = secret && containsAnswer(text, secret);

  if (secret && isDrawer && leaked) {
    privateNotice(player, '画画的人不能把答案发到聊天里');
    return;
  }
  if (secret && player.guessed && leaked) {
    privateNotice(player, '你已经猜对了，不能再把答案发出来');
    return;
  }
  if (secret && !isDrawer && !player.guessed && (isCorrectGuess(text, secret) || leaked)) {
    awardCorrect(room, player);
    if (allGuessersDone(room)) endRound(room, 'all');
    else sendState(room);
    return;
  }

  addMessage(room, { type: 'chat', name: player.name, text });
  sendState(room);
}

function beginChainReveal(room) {
  clearTimers(room);
  room.phase = 'chainReveal';
  room.chainStep = '';
  room.wordChoices = [];
  room.timeLeft = 0;
  room.drawerId = '';
  addMessage(room, { type: 'system', text: '揭晓！往下看每张图，投票像不像' });
  sendState(room);
}

function tooFewForChain(room) {
  if (connectedPlayers(room).length >= 2) return false;
  if (room.chain.some((step) => step.done)) beginChainReveal(room);
  else returnToLobby(room, '人数不够，链条结束了');
  return true;
}

function beginChainGuess(room) {
  while (room.chain[room.chainIndex] && room.chain[room.chainIndex].done) {
    room.chainIndex += 1;
  }
  if (room.chainIndex >= room.chain.length) {
    if (room.chain.some((step) => step.done || step.word)) beginChainReveal(room);
    else returnToLobby(room, '没有可以继续的链条');
    return;
  }

  const step = room.chain[room.chainIndex];
  const stillHere = room.players.some((player) => player.id === step.playerId);
  if (!stillHere) {
    room.chain.splice(room.chainIndex, 1);
    beginChainGuess(room);
    return;
  }

  room.phase = 'chainGuess';
  room.chainStep = 'guess';
  room.drawerId = step.playerId;
  room.wordChoices = room.chainIndex === 0 ? pickThree(room) : [];
  const seconds = room.chainIndex === 0 ? CHOOSE_SECONDS : GUESS_SECONDS;
  const label = room.chainIndex === 0
    ? '轮到 ' + step.name + ' 选一个词'
    : '轮到 ' + step.name + ' 看上一张图';
  addMessage(room, { type: 'system', text: label });
  startCountdown(room, seconds, () => {
    if (room.phase !== 'chainGuess') return;
    if (room.chainIndex === 0) acceptChainWord(room, room.wordChoices[0] || '看不懂');
    else acceptChainWord(room, '看不懂');
  });
  sendState(room);
  deliverCanvas(room);
}

function beginChainDraw(room) {
  const step = currentStep(room);
  if (!step || room.chainIndex >= room.chain.length - 1) {
    if (step) {
      step.done = true;
      step.drew = false;
    }
    beginChainReveal(room);
    return;
  }
  room.phase = 'chainDraw';
  room.chainStep = 'draw';
  room.drawerId = step.playerId;
  step.strokes = [];
  startCountdown(room, DRAW_SECONDS, () => {
    if (room.phase !== 'chainDraw') return;
    finishChainDraw(room);
  });
  sendState(room);
  deliverCanvas(room);
}

function acceptChainWord(room, word) {
  if (room.phase !== 'chainGuess') return;
  const step = currentStep(room);
  if (!step || step.done) return;
  step.word = word;
  room.wordChoices = [];
  if (room.chainIndex >= room.chain.length - 1) {
    step.done = true;
    step.drew = false;
    addMessage(room, { type: 'system', text: step.name + ' 写下了最后的猜测' });
    beginChainReveal(room);
    return;
  }
  addMessage(room, { type: 'system', text: step.name + ' 开始画了' });
  beginChainDraw(room);
}

function finishChainDraw(room) {
  if (room.phase !== 'chainDraw') return;
  const step = currentStep(room);
  if (!step) return;
  step.done = true;
  step.drew = true;
  addMessage(room, { type: 'system', text: step.name + ' 画好了' });
  clearTimers(room);
  room.chainIndex += 1;
  if (room.chainIndex >= room.chain.length) {
    beginChainReveal(room);
    return;
  }
  beginChainGuess(room);
}

function onChainPlayerGone(room, playerId) {
  const index = room.chain.findIndex((step) => step.playerId === playerId);
  if (index === -1) {
    if (!tooFewForChain(room)) sendState(room);
    return;
  }

  const step = room.chain[index];
  const wasCurrent = index === room.chainIndex && !step.done;
  const keepPartial = wasCurrent && room.chainStep === 'draw' && step.word;

  if (!step.done && !keepPartial) {
    room.chain.splice(index, 1);
    if (index < room.chainIndex) room.chainIndex -= 1;
  } else if (keepPartial) {
    step.done = true;
    step.drew = true;
  }

  if (tooFewForChain(room)) return;

  if (!wasCurrent) {
    sendState(room);
    return;
  }

  if (keepPartial) {
    clearTimers(room);
    room.chainIndex += 1;
    if (room.chainIndex >= room.chain.length) beginChainReveal(room);
    else beginChainGuess(room);
    return;
  }

  if (room.chainIndex >= room.chain.length || !room.chain[room.chainIndex] || room.chain[room.chainIndex].done) {
    if (room.chain.some((item) => item.done)) beginChainReveal(room);
    else returnToLobby(room, '回到等待');
    return;
  }
  beginChainGuess(room);
}

function beginGame(room, player) {
  if (!player || player.id !== room.hostId) return '只有房主可以开始';
  if (!['lobby', 'finished', 'chainReveal'].includes(room.phase)) return '游戏已经开始了';
  const online = connectedPlayers(room);
  if (online.length < 2) return '至少需要 2 个人才能开始';

  clearTimers(room);
  for (const item of room.players) {
    item.score = 0;
    item.guessed = false;
  }
  room.messages = [];
  room.strokes = [];
  room.answer = null;
  room.wordChoices = [];
  room.roundAwards = [];
  room.correctCount = 0;
  room.usedWords = new Set();
  room.votes = {};
  room.turnOrder = online.map((item) => item.id);
  room.turnIndex = -1;
  room.drawerId = '';
  room.chain = online.map((item) => ({
    playerId: item.id,
    name: item.name,
    word: '',
    strokes: [],
    done: false,
    drew: false,
  }));
  room.chainIndex = 0;
  room.chainStep = '';

  if (room.mode === 'chain') {
    addMessage(room, { type: 'system', text: '揭露模式开始！第一位先想一个词再画' });
    beginChainGuess(room);
  } else {
    addMessage(room, { type: 'system', text: '游戏开始！每个人画一次' });
    advanceTurn(room);
  }
  return '';
}

function dropPlayer(room, playerId) {
  const index = room.players.findIndex((player) => player.id === playerId);
  if (index < 0) return;
  const player = room.players[index];
  if (player.leaveTimer) clearTimeout(player.leaveTimer);
  const name = player.name;
  const wasDrawer = room.drawerId === playerId;
  room.players.splice(index, 1);

  for (const bag of Object.values(room.votes)) delete bag[playerId];

  if (room.players.length === 0) {
    clearTimers(room);
    rooms.delete(room.code);
    return;
  }

  if (room.hostId === playerId) {
    const next = room.players.find((item) => item.connected) || room.players[0];
    room.hostId = next.id;
    addMessage(room, { type: 'system', text: name + ' 离开了，' + next.name + ' 成为房主' });
  } else {
    addMessage(room, { type: 'system', text: name + ' 离开了房间' });
  }

  const chainRunning = room.mode === 'chain' && ['chainGuess', 'chainDraw', 'chainReveal'].includes(room.phase);
  if (chainRunning) {
    if (room.phase === 'chainReveal') {
      sendState(room);
      return;
    }
    onChainPlayerGone(room, playerId);
    return;
  }

  if (room.phase === 'lobby' || room.phase === 'finished') {
    sendState(room);
    return;
  }

  if (connectedPlayers(room).length < 2) {
    clearTimers(room);
    const answer = room.answer;
    room.phase = 'lobby';
    room.drawerId = '';
    room.wordChoices = [];
    room.timeLeft = 0;
    room.answer = null;
    if (answer) addMessage(room, { type: 'system', text: '人数不够了。答案是「' + answer + '」' });
    else addMessage(room, { type: 'system', text: '人数不够了，回到等待' });
    sendState(room);
    return;
  }

  if (wasDrawer && room.phase === 'drawing') {
    endRound(room, 'leave');
    return;
  }
  if (wasDrawer && room.phase === 'choosing') {
    clearTimers(room);
    addMessage(room, { type: 'system', text: '画画的人离开了，换下一位' });
    advanceTurn(room);
    return;
  }
  if (room.phase === 'drawing' && allGuessersDone(room)) {
    endRound(room, 'all');
    return;
  }
  sendState(room);
}

function bindSocket(room, player, socket) {
  if (player.leaveTimer) {
    clearTimeout(player.leaveTimer);
    player.leaveTimer = null;
  }
  player.connected = true;
  player.socketId = socket.id;
  socket.data.code = room.code;
  socket.data.playerId = player.id;
  socket.join(room.code);
}

function detachSocket(socket) {
  if (socket.data.code) socket.leave(socket.data.code);
  socket.data.code = null;
  socket.data.playerId = null;
}

function addPlayer(room, socket, name, token) {
  const player = {
    id: token,
    socketId: null,
    name,
    score: 0,
    guessed: false,
    connected: false,
    leaveTimer: null,
  };
  room.players.push(player);
  bindSocket(room, player, socket);
  if (room.mode !== 'chain' && !['lobby', 'finished', 'chainReveal'].includes(room.phase)) {
    if (!room.turnOrder.includes(player.id)) room.turnOrder.push(player.id);
  }
  return player;
}

function takeTokenOut(token) {
  for (const room of [...rooms.values()]) {
    if (room.players.some((player) => player.id === token)) dropPlayer(room, token);
  }
}

function locate(socket) {
  const room = rooms.get(socket.data.code);
  if (!room) return null;
  const player = room.players.find((item) => item.id === socket.data.playerId);
  if (!player || player.socketId !== socket.id) return null;
  return { room, player };
}

function rememberDisconnect(socket) {
  const room = rooms.get(socket.data.code);
  if (!room) return;
  const player = room.players.find((item) => item.id === socket.data.playerId);
  if (!player || player.socketId !== socket.id) return;
  player.connected = false;
  player.socketId = null;
  sendState(room);
  if (player.leaveTimer) clearTimeout(player.leaveTimer);
  player.leaveTimer = setTimeout(() => {
    player.leaveTimer = null;
    if (player.connected) return;
    if (!rooms.get(room.code)) return;
    dropPlayer(room, player.id);
  }, LEAVE_GRACE_MS);
}

function sanitizeOp(op) {
  if (!op || typeof op !== 'object') return null;
  if (op.kind === 'clear') return { kind: 'clear' };
  if (op.kind !== 'start' && op.kind !== 'move') return null;
  const id = String(op.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
  if (!id) return null;
  const x = Number(op.x);
  const y = Number(op.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const safe = {
    kind: op.kind,
    id,
    x: Math.min(1, Math.max(0, x)),
    y: Math.min(1, Math.max(0, y)),
  };
  if (op.kind === 'start') {
    const color = String(op.color || '');
    safe.color = /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : '#111111';
    const width = Number(op.width);
    safe.width = Number.isFinite(width) ? Math.min(0.08, Math.max(0.008, width)) : 0.012;
    safe.eraser = op.eraser === true;
  }
  return safe;
}

function relayDraw(room, sender, op) {
  for (const player of room.players) {
    if (!player.socketId || player.socketId === sender.id) continue;
    if (room.mode === 'chain' && !canWatchChain(room, player.id)) continue;
    const socket = io.sockets.sockets.get(player.socketId);
    if (socket) socket.emit('draw', op);
  }
}

function storeStroke(list, op) {
  if (op.kind === 'clear') {
    list.length = 0;
    return list;
  }
  list.push(op);
  if (list.length > 4000) list.splice(0, list.length - 4000);
  return list;
}

function onConnection(socket) {
  socket.on('createRoom', (payload) => {
    const name = cleanName(payload && payload.name);
    const token = cleanToken(payload && payload.token);
    if (!name) {
      socket.emit('oops', '请填写昵称（中文、字母或数字，最多 8 个字）');
      return;
    }
    if (!token) {
      socket.emit('oops', '页面有点问题，请刷新后再试');
      return;
    }
    detachSocket(socket);
    takeTokenOut(token);
    const room = createRoom();
    const player = addPlayer(room, socket, name, token);
    room.hostId = player.id;
    console.log('[' + room.code + '] ' + name + ' 创建了房间');
    sendState(room);
    sendCanvasTo(player, room);
  });

  socket.on('joinRoom', (payload) => {
    const name = cleanName(payload && payload.name);
    const token = cleanToken(payload && payload.token);
    const code = cleanCode(payload && payload.code);
    if (!name) {
      socket.emit('oops', '请填写昵称（中文、字母或数字，最多 8 个字）');
      return;
    }
    if (!token) {
      socket.emit('oops', '页面有点问题，请刷新后再试');
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      socket.emit('oops', '找不到这个房间');
      return;
    }
    const same = room.players.find((player) => player.id === token);
    if (same) {
      detachSocket(socket);
      bindSocket(room, same, socket);
      sendState(room);
      sendCanvasTo(same, room);
      return;
    }
    if (room.players.some((player) => player.name === name)) {
      socket.emit('oops', '已经有人用这个昵称了');
      return;
    }
    if (room.players.length >= MAX_PLAYERS) {
      socket.emit('oops', '房间已满（最多 6 人）');
      return;
    }
    detachSocket(socket);
    takeTokenOut(token);
    if (!rooms.get(code)) {
      socket.emit('oops', '找不到这个房间');
      return;
    }
    const player = addPlayer(room, socket, name, token);
    if (!room.hostId) room.hostId = player.id;
    addMessage(room, { type: 'system', text: name + ' 加入了房间' });
    console.log('[' + room.code + '] ' + name + ' 加入，当前 ' + room.players.length + ' 人');
    sendState(room);
    sendCanvasTo(player, room);
  });

  socket.on('resume', (payload) => {
    const token = cleanToken(payload && payload.token);
    const code = cleanCode(payload && payload.code);
    const room = token && rooms.get(code);
    const player = room && room.players.find((item) => item.id === token);
    if (!room || !player) {
      socket.emit('resumeFailed');
      return;
    }
    bindSocket(room, player, socket);
    sendState(room);
    sendCanvasTo(player, room);
  });

  socket.on('leaveRoom', () => {
    const room = rooms.get(socket.data.code);
    const playerId = socket.data.playerId;
    detachSocket(socket);
    if (room && playerId) dropPlayer(room, playerId);
    socket.emit('left');
  });

  socket.on('setMode', (payload) => {
    const found = locate(socket);
    if (!found) return;
    const mode = payload && payload.mode;
    if (mode !== 'classic' && mode !== 'chain') return;
    if (!['lobby', 'finished', 'chainReveal'].includes(found.room.phase)) return;
    if (found.player.id !== found.room.hostId) {
      privateNotice(found.player, '只有房主可以换模式');
      return;
    }
    found.room.mode = mode;
    sendState(found.room);
  });

  socket.on('startGame', () => {
    const found = locate(socket);
    if (!found) return;
    const error = beginGame(found.room, found.player);
    if (error) socket.emit('oops', error);
  });

  socket.on('backToLobby', () => {
    const found = locate(socket);
    if (!found) return;
    if (found.player.id !== found.room.hostId) return;
    if (!['finished', 'chainReveal'].includes(found.room.phase)) return;
    returnToLobby(found.room, '房主回到了等待，可以换一种模式');
  });

  socket.on('pickWord', (payload) => {
    const found = locate(socket);
    if (!found) return;
    const { room, player } = found;
    if (room.mode === 'chain') {
      if (room.phase !== 'chainGuess' || room.chainIndex !== 0) return;
      const step = currentStep(room);
      if (!step || step.playerId !== player.id) return;
      let word = '';
      if (payload && payload.custom) word = cleanChainWord(payload.custom);
      else if (payload && room.wordChoices.includes(payload.word)) word = payload.word;
      if (!word) {
        privateNotice(player, '请选一个词，或自己写 2 到 12 个字');
        return;
      }
      acceptChainWord(room, word);
      return;
    }
    if (room.phase !== 'choosing' || player.id !== room.drawerId) return;
    if (!payload || !room.wordChoices.includes(payload.word)) return;
    beginDrawing(room, payload.word);
  });

  socket.on('submitGuess', (payload) => {
    const found = locate(socket);
    if (!found) return;
    if (found.room.mode !== 'chain' || found.room.phase !== 'chainGuess') return;
    if (found.room.chainIndex === 0) return;
    const step = currentStep(found.room);
    if (!step || step.playerId !== found.player.id) return;
    const word = cleanChainWord(payload && payload.text);
    if (!word) {
      privateNotice(found.player, '写一个 2 到 12 个字的词');
      return;
    }
    acceptChainWord(found.room, word);
  });

  socket.on('finishTurn', () => {
    const found = locate(socket);
    if (!found) return;
    if (found.room.mode !== 'chain' || found.room.phase !== 'chainDraw') return;
    const step = currentStep(found.room);
    if (!step || step.playerId !== found.player.id) return;
    finishChainDraw(found.room);
  });

  socket.on('vote', (payload) => {
    const found = locate(socket);
    if (!found) return;
    if (found.room.phase !== 'chainReveal') return;
    const stepIndex = Number(payload && payload.step);
    const choice = payload && payload.choice;
    if (choice !== 'yes' && choice !== 'no') return;
    const item = found.room.chain[stepIndex];
    if (!item || !item.drew) return;
    if (!found.room.votes[stepIndex]) found.room.votes[stepIndex] = {};
    found.room.votes[stepIndex][found.player.id] = choice;
    sendState(found.room);
  });

  socket.on('chat', (payload) => {
    const found = locate(socket);
    if (!found) return;
    handleChat(found.room, found.player, payload && payload.text);
  });

  socket.on('draw', (payload) => {
    const found = locate(socket);
    if (!found) return;
    const op = sanitizeOp(payload);
    if (!op) return;
    const { room, player } = found;
    if (room.mode === 'chain') {
      if (room.phase !== 'chainDraw') return;
      const step = currentStep(room);
      if (!step || step.playerId !== player.id) return;
      if (op.kind === 'clear') step.strokes = [];
      else storeStroke(step.strokes, op);
      relayDraw(room, socket, op);
      return;
    }
    if (room.phase !== 'drawing' || player.id !== room.drawerId) return;
    if (op.kind === 'clear') room.strokes = [];
    else storeStroke(room.strokes, op);
    relayDraw(room, socket, op);
  });

  socket.on('disconnect', () => rememberDisconnect(socket));
}

function closeGame() {
  for (const room of rooms.values()) {
    clearTimers(room);
    for (const player of room.players) {
      if (player.leaveTimer) clearTimeout(player.leaveTimer);
      player.leaveTimer = null;
    }
  }
  rooms.clear();
  if (io) {
    io.close();
    io = null;
  }
}

function printUrls(port) {
  console.log('');
  console.log('你画我猜已启动');
  console.log('本机打开: http://localhost:' + port);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const v4 = net.family === 'IPv4' || net.family === 4;
      if (v4 && !net.internal) {
        console.log('同一 Wi-Fi 的手机打开: http://' + net.address + ':' + port);
      }
    }
  }
  console.log('不同网络的朋友要一起玩，必须能打开上面的网址。请看 README。');
  console.log('');
}

function startServer(options = {}) {
  const app = express();
  app.use(express.static(path.join(__dirname, 'public')));
  const server = http.createServer(app);
  io = new Server(server);
  io.on('connection', onConnection);
  const port = options.port == null ? PORT : options.port;
  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      resolve({
        port: server.address().port,
        close(callback) {
          closeGame();
          server.close(() => {
            if (callback) callback();
          });
        },
      });
    });
  });
}

if (require.main === module) {
  startServer().then(({ port }) => printUrls(port));
}

module.exports = { startServer };
