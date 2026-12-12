// 用几个假的玩家连上同一个服务器，检查两种模式。
// 计时调短，避免真的等 90 秒。

process.env.DRAW_SECONDS = '8';
process.env.CHOOSE_SECONDS = '4';
process.env.GUESS_SECONDS = '8';
process.env.REVEAL_SECONDS = '1';
process.env.LEAVE_GRACE_MS = '400';

const assert = require('assert');
const { io } = require('socket.io-client');
const { startServer } = require('../server');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function token(name) {
  return (name + 'tokenxxxx').replace(/[^a-z0-9]/gi, 'x').slice(0, 16).toLowerCase();
}

async function connect(port) {
  const socket = io('http://127.0.0.1:' + port, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接超时')), 4000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const bag = { state: null, history: [], oops: [], draws: [], canvas: [] };
  socket.on('state', (state) => {
    bag.state = state;
    bag.history.push(state);
  });
  socket.on('oops', (text) => bag.oops.push(text));
  socket.on('draw', (op) => bag.draws.push(op));
  socket.on('canvas', (ops) => {
    bag.canvas = ops;
  });
  return { socket, bag };
}

async function waitFor(bag, predicate, label, timeout) {
  const limit = timeout || 5000;
  const start = Date.now();
  while (Date.now() - start < limit) {
    if (bag.state && predicate(bag.state)) return bag.state;
    await sleep(30);
  }
  throw new Error(label + ' 超时，当前阶段 ' + (bag.state && bag.state.phase));
}

async function waitUntil(predicate, label, timeout) {
  const limit = timeout || 5000;
  const start = Date.now();
  while (Date.now() - start < limit) {
    if (predicate()) return;
    await sleep(30);
  }
  throw new Error(label + ' 超时');
}

function assertHidden(state, word, label) {
  const blob = JSON.stringify(state);
  assert.ok(!blob.includes(word), label + ' 泄漏了「' + word + '」');
}

function messagesHave(state, word) {
  return JSON.stringify(state.messages).includes(word);
}

async function leaveAll(players) {
  for (const player of players) {
    if (player.socket.connected) player.socket.emit('leaveRoom');
  }
  await sleep(80);
  for (const player of players) player.socket.close();
}

async function testClassic(port) {
  const host = await connect(port);
  const red = await connect(port);
  const gang = await connect(port);
  host.socket.emit('createRoom', { name: '小明', token: token('hostclassic') });
  await waitFor(host.bag, (state) => state.phase === 'lobby' && state.players.length === 1, '房主进入');
  const code = host.bag.state.code;

  red.socket.emit('joinRoom', { name: '小红', token: token('redclassic'), code });
  gang.socket.emit('joinRoom', { name: '小刚', token: token('gangclassic'), code });
  await waitFor(host.bag, (state) => state.players.length === 3, '三人到齐');

  red.socket.emit('startGame');
  await sleep(150);
  assert.equal(host.bag.state.phase, 'lobby');
  assert.ok(red.bag.oops.some((text) => text.includes('房主')));

  red.socket.emit('setMode', { mode: 'chain' });
  await sleep(120);
  assert.equal(host.bag.state.mode, 'classic');

  host.socket.emit('startGame');
  await waitFor(host.bag, (state) => state.phase === 'choosing' && state.youAreUp, '轮到房主选词');
  const choices = host.bag.state.wordChoices.slice();
  assert.equal(choices.length, 3);
  for (const word of choices) assertHidden(red.bag.state, word, '猜题的人');

  const answer = choices[0];
  host.socket.emit('pickWord', { word: answer });
  await waitFor(red.bag, (state) => state.phase === 'drawing' && state.wordLength === [...answer].length, '开始画');
  assert.equal(host.bag.state.yourWord, answer);
  assert.equal(red.bag.state.yourWord, '');
  assertHidden(red.bag.state, answer, '画画阶段的猜题者');
  assertHidden(gang.bag.state, answer, '画画阶段的另一位');

  const stroke = { kind: 'start', id: 'pen001', x: 0.2, y: 0.3, color: '#111111', width: 0.012, eraser: false };
  host.socket.emit('draw', stroke);
  host.socket.emit('draw', { kind: 'move', id: 'pen001', x: 0.5, y: 0.6 });
  await waitUntil(() => red.bag.draws.some((op) => op.id === 'pen001'), '笔迹同步');
  assert.ok(red.bag.draws.some((op) => op.kind === 'move' && op.id === 'pen001'));
  assert.ok(!host.bag.draws.some((op) => op.id === 'pen001'));

  red.socket.emit('draw', { kind: 'start', id: 'cheat01', x: 0.1, y: 0.1, color: '#ff0000', width: 0.012, eraser: false });
  await sleep(150);
  assert.ok(!host.bag.draws.some((op) => op.id === 'cheat01'));

  const late = await connect(port);
  late.socket.emit('joinRoom', { name: '小路', token: token('lateclassic'), code });
  await waitFor(late.bag, (state) => state.players.some((player) => player.name === '小路'), '晚加入');
  await waitUntil(() => (late.bag.canvas || []).some((op) => op.id === 'pen001'), '晚加入要看到已经画的线');
  late.socket.emit('leaveRoom');
  await waitFor(host.bag, (state) => state.players.length === 3, '晚加入的人离开');

  gang.socket.emit('chat', { text: '不对' });
  await waitFor(host.bag, (state) => state.messages.some((message) => message.text === '不对' && message.name === '小刚'), '错误猜测公开');

  red.socket.emit('chat', { text: '我觉得是' + answer + '呀' });
  await waitFor(host.bag, (state) => state.messages.some((message) => message.type === 'correct' && message.name === '小红'), '小红猜对');
  const correct = host.bag.state.messages.find((message) => message.type === 'correct' && message.name === '小红');
  assert.equal(correct.text, '*'.repeat([...answer].length));
  assert.ok(!messagesHave(host.bag.state, answer));
  assert.ok(!messagesHave(red.bag.state, '我觉得是' + answer + '呀'));
  assertHidden(gang.bag.state, answer, '别人猜对之后');

  const beforeLeak = host.bag.state.messages.length;
  host.socket.emit('chat', { text: answer });
  red.socket.emit('chat', { text: '答案是' + answer });
  await sleep(150);
  assert.ok(host.bag.oops.some((text) => text.includes('不能')));
  assert.ok(red.bag.oops.some((text) => text.includes('不能')));
  assert.equal(host.bag.state.messages.length, beforeLeak);
  assert.ok(!messagesHave(gang.bag.state, answer));

  red.socket.emit('chat', { text: '加油' });
  await waitFor(gang.bag, (state) => state.messages.some((message) => message.text === '加油'), '猜对的人仍可聊天');

  const spaced = [...answer].join(' ');
  gang.socket.emit('chat', { text: spaced });
  await waitFor(host.bag, (state) => state.phase === 'reveal' && state.revealAnswer === answer, '全部猜对后揭晓');
  const ming = host.bag.state.players.find((player) => player.name === '小明');
  const hong = host.bag.state.players.find((player) => player.name === '小红');
  const gangScore = host.bag.state.players.find((player) => player.name === '小刚');
  assert.equal(ming.score, 50);
  assert.equal(hong.score, 100);
  assert.equal(gangScore.score, 80);
  assert.ok(host.bag.state.messages.some((message) => message.type === 'system' && message.text.includes(answer)));

  await waitFor(red.bag, (state) => state.phase === 'choosing' && state.youAreUp, '换下一位画', 4000);
  assert.ok(!red.bag.state.wordChoices.includes(answer));
  await leaveAll([host, red, gang, late]);
  console.log('经典模式通过');
}

async function testClassicTimeout(port) {
  const host = await connect(port);
  const guest = await connect(port);
  host.socket.emit('createRoom', { name: '甲', token: token('timeouthost') });
  await waitFor(host.bag, (state) => state.code, '超时测试建房');
  guest.socket.emit('joinRoom', { name: '乙', token: token('timeoutguest'), code: host.bag.state.code });
  await waitFor(host.bag, (state) => state.players.length === 2, '超时测试两人');
  host.socket.emit('startGame');
  await waitFor(guest.bag, (state) => state.phase === 'reveal', '时间到揭晓', 20000);
  const word = guest.bag.state.revealAnswer;
  assert.ok(word);
  assert.ok(guest.bag.state.messages.some((message) => message.text.includes('时间到') && message.text.includes(word)));
  const leakedEarly = guest.bag.history.some((state) => state.phase !== 'reveal' && JSON.stringify(state).includes(word));
  assert.equal(leakedEarly, false);
  await leaveAll([host, guest]);
  console.log('经典倒计时通过');
}

async function testChain(port) {
  const first = await connect(port);
  const second = await connect(port);
  const third = await connect(port);
  first.socket.emit('createRoom', { name: '甲', token: token('chain1') });
  await waitFor(first.bag, (state) => state.code, '揭露建房');
  const code = first.bag.state.code;
  second.socket.emit('joinRoom', { name: '乙', token: token('chain2'), code });
  third.socket.emit('joinRoom', { name: '丙', token: token('chain3'), code });
  await waitFor(first.bag, (state) => state.players.length === 3, '揭露三人');

  first.socket.emit('setMode', { mode: 'chain' });
  await waitFor(second.bag, (state) => state.mode === 'chain', '换成揭露模式');
  first.socket.emit('startGame');
  await waitFor(first.bag, (state) => state.phase === 'chainGuess' && state.wordChoices.length === 3, '第一位选词');
  for (const word of first.bag.state.wordChoices) {
    assertHidden(second.bag.state, word, '第二位在选词时');
    assertHidden(third.bag.state, word, '第三位在选词时');
  }

  const original = '测试词一';
  const middle = '测试词二';
  const ending = '测试词三';
  first.socket.emit('chat', { text: first.bag.state.wordChoices[0] });
  await sleep(120);
  assert.ok(first.bag.oops.length > 0);
  assert.ok(!messagesHave(second.bag.state, first.bag.state.wordChoices[0]));

  first.socket.emit('pickWord', { custom: original });
  await waitFor(first.bag, (state) => state.phase === 'chainDraw' && state.yourWord === original, '第一位开始画');
  assert.equal(second.bag.state.yourWord, '');
  assert.equal(second.bag.state.waiting, true);
  assertHidden(second.bag.state, original, '第二位在第一张画画时');
  assertHidden(third.bag.state, original, '第三位在第一张画画时');

  first.socket.emit('draw', { kind: 'start', id: 'chaina', x: 0.2, y: 0.2, color: '#e23d3d', width: 0.03, eraser: false });
  first.socket.emit('draw', { kind: 'move', id: 'chaina', x: 0.7, y: 0.7 });
  await sleep(200);
  assert.equal(second.bag.draws.some((op) => op.id === 'chaina'), false);
  assert.equal(third.bag.draws.some((op) => op.id === 'chaina'), false);

  first.socket.emit('finishTurn');
  await waitFor(second.bag, (state) => state.phase === 'chainGuess' && state.youAreUp && state.seePrevious, '第二位看图');
  await waitUntil(() => (second.bag.canvas || []).some((op) => op.id === 'chaina'), '第二位收到上一张图');
  assert.ok(!(third.bag.canvas || []).some((op) => op.id === 'chaina'));
  assertHidden(second.bag.state, original, '第二位看图时');
  assertHidden(third.bag.state, original, '第三位在第二位猜的时候');

  second.socket.emit('submitGuess', { text: middle });
  await waitFor(second.bag, (state) => state.phase === 'chainDraw' && state.yourWord === middle, '第二位作画');
  assert.equal(first.bag.state.watching, true);
  assert.equal(third.bag.state.waiting, true);
  assertHidden(third.bag.state, original, '第三位仍不知道原词');
  assertHidden(third.bag.state, middle, '第三位不知道第二位写的词');
  assertHidden(first.bag.state, middle, '第一位也不该看到第二位的词');

  second.socket.emit('draw', { kind: 'start', id: 'chainb', x: 0.4, y: 0.4, color: '#111111', width: 0.012, eraser: false });
  await waitUntil(() => first.bag.draws.some((op) => op.id === 'chainb'), '前面的人能看这一棒');
  await sleep(120);
  assert.equal(third.bag.draws.some((op) => op.id === 'chainb'), false);

  first.socket.emit('chat', { text: '我觉得是' + original });
  second.socket.emit('chat', { text: middle });
  await sleep(150);
  assert.ok(first.bag.oops.some((text) => text.includes('不能说')));
  assert.ok(second.bag.oops.some((text) => text.includes('不能说')));
  assert.ok(!messagesHave(third.bag.state, original));
  assert.ok(!messagesHave(third.bag.state, middle));

  first.socket.emit('chat', { text: '这张图真逗' });
  await waitFor(third.bag, (state) => state.messages.some((message) => message.text === '这张图真逗'), '普通评论可以发');

  second.socket.emit('finishTurn');
  await waitFor(third.bag, (state) => state.phase === 'chainGuess' && state.youAreUp, '最后一位看图');
  assert.equal(third.bag.state.seePrevious, true);
  await waitUntil(() => (third.bag.canvas || []).some((op) => op.id === 'chainb'), '最后一位只看到上一张图');
  assert.ok(!(third.bag.canvas || []).some((op) => op.id === 'chaina'));
  assertHidden(third.bag.state, original, '最后一位看图时');
  assertHidden(third.bag.state, middle, '最后一位看图时');

  third.socket.emit('submitGuess', { text: ending });
  await waitFor(first.bag, (state) => state.phase === 'chainReveal', '揭晓');
  assert.notEqual(third.bag.history.some((state) => state.phase === 'chainDraw' && state.youAreUp), true);

  const story = first.bag.state.story;
  assert.equal(story.length, 3);
  assert.equal(story[0].word, original);
  assert.equal(story[0].drew, true);
  assert.equal(story[0].canVote, true);
  assert.ok(story[0].strokes.some((op) => op.id === 'chaina'));
  assert.equal(story[1].word, middle);
  assert.equal(story[1].drew, true);
  assert.ok(story[1].strokes.some((op) => op.id === 'chainb'));
  assert.equal(story[2].word, ending);
  assert.equal(story[2].drew, false);
  assert.equal(story[2].canVote, false);

  first.socket.emit('vote', { step: 0, choice: 'yes' });
  second.socket.emit('vote', { step: 0, choice: 'no' });
  third.socket.emit('vote', { step: 2, choice: 'yes' });
  await waitFor(first.bag, (state) => state.story[0].yes === 1 && state.story[0].no === 1, '投票计数');
  assert.equal(first.bag.state.story[2].yes, 0);
  assert.equal(first.bag.state.story[0].mine, 'yes');
  assert.equal(second.bag.state.story[0].mine, 'no');

  second.socket.emit('vote', { step: 0, choice: 'yes' });
  third.socket.emit('vote', { step: 1, choice: 'no' });
  await waitFor(third.bag, (state) => state.story[0].yes === 2 && state.story[0].no === 0 && state.story[1].no === 1, '改票和下一张');
  await leaveAll([first, second, third]);
  console.log('揭露模式通过');
}

async function testChainLeave(port) {
  const first = await connect(port);
  const second = await connect(port);
  const third = await connect(port);
  first.socket.emit('createRoom', { name: '甲', token: token('leave1') });
  await waitFor(first.bag, (state) => state.code, '离开测试建房');
  const code = first.bag.state.code;
  second.socket.emit('joinRoom', { name: '乙', token: token('leave2'), code });
  third.socket.emit('joinRoom', { name: '丙', token: token('leave3'), code });
  await waitFor(first.bag, (state) => state.players.length === 3, '离开测试三人');
  first.socket.emit('setMode', { mode: 'chain' });
  await waitFor(second.bag, (state) => state.mode === 'chain', '离开测试切模式');
  first.socket.emit('startGame');
  await waitFor(first.bag, (state) => state.phase === 'chainGuess' && state.youAreUp, '离开测试选词');
  first.socket.emit('pickWord', { custom: '测试词甲' });
  await waitFor(first.bag, (state) => state.phase === 'chainDraw', '离开测试作画');
  first.socket.emit('draw', { kind: 'start', id: 'leavea', x: 0.3, y: 0.3, color: '#111111', width: 0.012, eraser: false });
  first.socket.emit('finishTurn');
  await waitFor(second.bag, (state) => state.youAreUp && state.phase === 'chainGuess', '轮到中间的人');
  second.socket.disconnect();
  await waitFor(third.bag, (state) => state.phase === 'chainGuess' && state.youAreUp && state.chainLength === 2, '跳过离开的人', 4000);
  assertHidden(third.bag.state, '测试词甲', '跳过之后仍不泄题');
  assert.equal(third.bag.state.seePrevious, true);
  third.socket.emit('submitGuess', { text: '测试词丙' });
  await waitFor(first.bag, (state) => state.phase === 'chainReveal', '人少了也揭晓');
  assert.equal(first.bag.state.story.length, 2);
  assert.equal(first.bag.state.story[0].word, '测试词甲');
  assert.equal(first.bag.state.story[0].canVote, true);
  assert.equal(first.bag.state.story[1].name, '丙');
  assert.equal(first.bag.state.story[1].drew, false);
  first.socket.emit('vote', { step: 0, choice: 'yes' });
  await waitFor(third.bag, (state) => state.story[0].yes === 1, '离开后仍能投票');
  await leaveAll([first, third]);
  console.log('揭露模式中途离开通过');
}

async function testResumeAndFull(port) {
  const host = await connect(port);
  host.socket.emit('createRoom', { name: '甲', token: token('resumehost') });
  await waitFor(host.bag, (state) => state.players.length === 1, '重连建房');
  const code = host.bag.state.code;
  const hostToken = token('resumehost');
  host.socket.disconnect();
  const again = await connect(port);
  again.socket.emit('resume', { token: hostToken, code });
  await waitFor(again.bag, (state) => state.youId === hostToken && state.players[0].connected, '刷新后回到座位');
  await sleep(700);
  assert.equal(again.bag.state.players.length, 1);
  assert.equal(again.bag.state.players[0].connected, true);

  const names = ['乙', '丙', '丁', '戊', '己'];
  const extras = [];
  for (let i = 0; i < names.length; i += 1) {
    const player = await connect(port);
    extras.push(player);
    player.socket.emit('joinRoom', { name: names[i], token: token('full' + i), code });
  }
  await waitFor(again.bag, (state) => state.players.length === 6, '满员 6 人');
  const overflow = await connect(port);
  overflow.socket.emit('joinRoom', { name: '庚', token: token('overflow'), code });
  await sleep(200);
  assert.ok(overflow.bag.oops.some((text) => text.includes('已满')));
  overflow.socket.emit('joinRoom', { name: '乙', token: token('dupename'), code });
  await sleep(150);
  assert.ok(overflow.bag.oops.some((text) => text.includes('昵称')));
  await leaveAll([again, ...extras, overflow]);
  console.log('重连和满员通过');
}

async function main() {
  const started = await startServer({ port: 0 });
  try {
    await testClassic(started.port);
    await testClassicTimeout(started.port);
    await testChain(started.port);
    await testChainLeave(started.port);
    await testResumeAndFull(started.port);
    console.log('全部测试通过');
  } finally {
    await new Promise((resolve) => started.close(resolve));
  }
}

const kill = setTimeout(() => {
  console.error('测试超时');
  process.exit(1);
}, 60000);

main().then(() => {
  clearTimeout(kill);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
