const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Game State ───────────────────────────────────────────────────────────────
let gameState = {
  phase: 'lobby',       // lobby | setup | jeopardy | double | final | gameover
  players: {},          // id -> { name, score, buzzing, finalWager, finalAnswer, finalJudged }
  board: null,          // { categories: [...], clues: [[...]] }
  doubleBoard: null,
  currentClue: null,    // { row, col, value, question, answer, isDailyDouble, round }
  buzzedPlayer: null,
  buzzOpen: false,
  round: 1,             // 1=Jeopardy, 2=Double, 3=Final
  finalCategory: null,
  finalQuestion: null,
  dailyDoubles: [],     // [{row,col}] for current round
  usedClues: new Set(),
  finalPhase: 'wager',  // wager | question | reveal
};

let hostWs = null;
const playerWsMap = {}; // playerId -> ws

function resetGame() {
  gameState = {
    phase: 'lobby',
    players: {},
    board: null,
    doubleBoard: null,
    currentClue: null,
    buzzedPlayer: null,
    buzzOpen: false,
    round: 1,
    finalCategory: null,
    finalQuestion: null,
    dailyDoubles: [],
    usedClues: new Set(),
    finalPhase: 'wager',
  };
}

function broadcast(msg) {
  const str = JSON.stringify(msg);
  wss.clients.forEach(c => { if (c.readyState === 1) c.send(str); });
}

function sendToHost(msg) {
  if (hostWs && hostWs.readyState === 1) hostWs.send(JSON.stringify(msg));
}

function sendToPlayer(id, msg) {
  const ws = playerWsMap[id];
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function getPublicState() {
  return {
    phase: gameState.phase,
    players: gameState.players,
    board: gameState.board,
    doubleBoard: gameState.doubleBoard,
    currentClue: gameState.currentClue,
    buzzedPlayer: gameState.buzzedPlayer,
    buzzOpen: gameState.buzzOpen,
    round: gameState.round,
    usedClues: [...gameState.usedClues],
    finalCategory: gameState.finalCategory,
    finalPhase: gameState.finalPhase,
    dailyDoubles: gameState.dailyDoubles,
  };
}

function assignDailyDoubles(round) {
  const count = round === 1 ? 1 : 2;
  const board = round === 1 ? gameState.board : gameState.doubleBoard;
  if (!board) return;
  const dd = [];
  const used = new Set();
  while (dd.length < count) {
    const row = Math.floor(Math.random() * 5);
    const col = Math.floor(Math.random() * board.categories.length);
    const key = `${row}-${col}`;
    if (!used.has(key)) { used.add(key); dd.push({ row, col }); }
  }
  gameState.dailyDoubles = dd;
}

function isDailyDouble(row, col) {
  return gameState.dailyDoubles.some(d => d.row === row && d.col === col);
}

function checkRoundComplete() {
  const board = gameState.round === 1 ? gameState.board : gameState.doubleBoard;
  if (!board) return false;
  const totalClues = board.categories.length * 5;
  let usedCount = 0;
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < board.categories.length; c++) {
      if (gameState.usedClues.has(`${gameState.round}-${r}-${c}`)) usedCount++;
    }
  }
  return usedCount >= totalClues;
}

// ─── WebSocket Handler ────────────────────────────────────────────────────────
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {

      case 'HOST_CONNECT':
        hostWs = ws;
        ws.role = 'host';
        ws.send(JSON.stringify({ type: 'FULL_STATE', state: getPublicState() }));
        break;

      case 'PLAYER_JOIN': {
        const id = msg.id || `p_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
        ws.playerId = id;
        ws.role = 'player';
        playerWsMap[id] = ws;
        if (!gameState.players[id]) {
          gameState.players[id] = { name: msg.name, score: 0, buzzing: false, finalWager: null, finalAnswer: null, finalJudged: false };
        } else {
          gameState.players[id].name = msg.name; // rejoin
        }
        ws.send(JSON.stringify({ type: 'JOINED', id, state: getPublicState() }));
        broadcast({ type: 'PLAYER_UPDATE', players: gameState.players });
        sendToHost({ type: 'PLAYER_UPDATE', players: gameState.players });
        break;
      }

      case 'START_GAME':
        gameState.phase = 'jeopardy';
        gameState.round = 1;
        gameState.usedClues = new Set();
        assignDailyDoubles(1);
        broadcast({ type: 'FULL_STATE', state: getPublicState() });
        break;

      case 'SET_BOARD':
        gameState.board = msg.board;
        gameState.doubleBoard = msg.doubleBoard;
        gameState.finalCategory = msg.finalCategory;
        gameState.finalQuestion = msg.finalQuestion;
        broadcast({ type: 'FULL_STATE', state: getPublicState() });
        break;

      case 'SELECT_CLUE': {
        const { row, col } = msg;
        const board = gameState.round === 1 ? gameState.board : gameState.doubleBoard;
        const clue = board.clues[row][col];
        const baseValue = (row + 1) * (gameState.round === 1 ? 200 : 400);
        const dd = isDailyDouble(row, col);
        gameState.currentClue = { row, col, value: baseValue, ...clue, isDailyDouble: dd, round: gameState.round };
        gameState.buzzedPlayer = null;
        gameState.buzzOpen = !dd; // DD: host opens buzz after wager
        gameState.usedClues.add(`${gameState.round}-${row}-${col}`);
        broadcast({ type: 'CLUE_SELECTED', clue: gameState.currentClue, buzzOpen: gameState.buzzOpen });
        break;
      }

      case 'DD_WAGER_SUBMITTED': {
        // Host relays wager from player for daily double
        const wager = Math.max(5, Math.min(msg.wager, Math.max(1000 * gameState.round, gameState.players[msg.playerId]?.score || 0)));
        if (gameState.currentClue) gameState.currentClue.ddWager = wager;
        gameState.buzzedPlayer = msg.playerId;
        gameState.buzzOpen = false;
        sendToHost({ type: 'DD_WAGER', playerId: msg.playerId, wager });
        broadcast({ type: 'DD_WAGER_ACCEPTED', playerId: msg.playerId, wager });
        break;
      }

      case 'OPEN_BUZZ':
        gameState.buzzOpen = true;
        gameState.buzzedPlayer = null;
        Object.keys(gameState.players).forEach(id => gameState.players[id].buzzing = false);
        broadcast({ type: 'BUZZ_OPEN' });
        break;

      case 'BUZZ_IN': {
        if (!gameState.buzzOpen || gameState.buzzedPlayer) return;
        const pid = msg.playerId;
        if (!gameState.players[pid]) return;
        gameState.buzzOpen = false;
        gameState.buzzedPlayer = pid;
        gameState.players[pid].buzzing = true;
        broadcast({ type: 'BUZZED', playerId: pid, playerName: gameState.players[pid].name });
        break;
      }

      case 'SPEECH_ANSWER':
        // Player sends speech transcript; host sees it
        sendToHost({ type: 'SPEECH_ANSWER', playerId: msg.playerId, transcript: msg.transcript });
        break;

      case 'JUDGE_CORRECT': {
        const pid = msg.playerId;
        const val = gameState.currentClue?.isDailyDouble ? gameState.currentClue.ddWager : gameState.currentClue?.value;
        if (gameState.players[pid]) gameState.players[pid].score += val;
        gameState.players[pid].buzzing = false;
        gameState.buzzedPlayer = null;
        broadcast({ type: 'JUDGMENT', correct: true, playerId: pid, score: gameState.players[pid].score, players: gameState.players });
        if (checkRoundComplete()) sendToHost({ type: 'ROUND_COMPLETE', round: gameState.round });
        break;
      }

      case 'JUDGE_WRONG': {
        const pid = msg.playerId;
        const val = gameState.currentClue?.isDailyDouble ? gameState.currentClue.ddWager : gameState.currentClue?.value;
        if (gameState.players[pid]) gameState.players[pid].score -= val;
        gameState.players[pid].buzzing = false;
        gameState.buzzedPlayer = null;
        if (!gameState.currentClue?.isDailyDouble) {
          gameState.buzzOpen = true; // reopen for others
          broadcast({ type: 'JUDGMENT', correct: false, playerId: pid, score: gameState.players[pid].score, players: gameState.players });
          broadcast({ type: 'BUZZ_OPEN' });
        } else {
          broadcast({ type: 'JUDGMENT', correct: false, playerId: pid, score: gameState.players[pid].score, players: gameState.players });
        }
        if (checkRoundComplete()) sendToHost({ type: 'ROUND_COMPLETE', round: gameState.round });
        break;
      }

      case 'SKIP_CLUE':
        gameState.buzzOpen = false;
        gameState.buzzedPlayer = null;
        broadcast({ type: 'CLUE_DISMISSED' });
        if (checkRoundComplete()) sendToHost({ type: 'ROUND_COMPLETE', round: gameState.round });
        break;

      case 'NEXT_ROUND':
        if (gameState.round === 1) {
          gameState.round = 2;
          gameState.phase = 'double';
          gameState.usedClues = new Set();
          assignDailyDoubles(2);
          broadcast({ type: 'FULL_STATE', state: getPublicState() });
        } else if (gameState.round === 2) {
          gameState.round = 3;
          gameState.phase = 'final';
          gameState.finalPhase = 'wager';
          Object.keys(gameState.players).forEach(id => {
            gameState.players[id].finalWager = null;
            gameState.players[id].finalAnswer = null;
            gameState.players[id].finalJudged = false;
          });
          broadcast({ type: 'FULL_STATE', state: getPublicState() });
          broadcast({ type: 'FINAL_START', category: gameState.finalCategory });
        }
        break;

      case 'FINAL_WAGER': {
        const pid = msg.playerId;
        const maxWager = Math.max(0, gameState.players[pid]?.score || 0);
        const wager = Math.max(0, Math.min(msg.wager, maxWager));
        if (gameState.players[pid]) gameState.players[pid].finalWager = wager;
        sendToHost({ type: 'FINAL_WAGER_IN', playerId: pid, wager, playerName: gameState.players[pid].name });
        // Check if all wagered
        const allWagered = Object.values(gameState.players).every(p => p.finalWager !== null);
        if (allWagered) sendToHost({ type: 'ALL_WAGERED' });
        break;
      }

      case 'REVEAL_FINAL_QUESTION':
        gameState.finalPhase = 'question';
        broadcast({ type: 'FINAL_QUESTION', question: gameState.finalQuestion, category: gameState.finalCategory });
        break;

      case 'FINAL_ANSWER': {
        const pid = msg.playerId;
        if (gameState.players[pid]) gameState.players[pid].finalAnswer = msg.answer;
        sendToHost({ type: 'FINAL_ANSWER_IN', playerId: pid, answer: msg.answer, playerName: gameState.players[pid].name });
        const allAnswered = Object.values(gameState.players).every(p => p.finalAnswer !== null);
        if (allAnswered) sendToHost({ type: 'ALL_ANSWERED' });
        break;
      }

      case 'FINAL_JUDGE': {
        const pid = msg.playerId;
        const correct = msg.correct;
        const player = gameState.players[pid];
        if (player) {
          player.score += correct ? player.finalWager : -player.finalWager;
          player.finalJudged = true;
        }
        broadcast({ type: 'FINAL_JUDGMENT', playerId: pid, correct, score: player.score, wager: player.finalWager, players: gameState.players });
        const allJudged = Object.values(gameState.players).every(p => p.finalJudged);
        if (allJudged) {
          gameState.phase = 'gameover';
          broadcast({ type: 'GAME_OVER', players: gameState.players });
        }
        break;
      }

      case 'RESET_GAME':
        resetGame();
        broadcast({ type: 'FULL_STATE', state: getPublicState() });
        break;
    }
  });

  ws.on('close', () => {
    if (ws.role === 'player' && ws.playerId) {
      // Keep player in state for rejoin, just remove ws ref
      delete playerWsMap[ws.playerId];
    }
  });
});

// ─── Claude API Proxy ─────────────────────────────────────────────────────────
app.post('/api/generate', async (req, res) => {
  const { subject, categories, apiKey } = req.body;
  try {
    const prompt = buildPrompt(subject, categories);
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4000,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    const data = await response.json();
    if (data.error) return res.status(400).json({ error: data.error.message });
    const text = data.content[0].text;
    const json = JSON.parse(text.replace(/```json|```/g, '').trim());
    res.json(json);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function buildPrompt(subject, categories) {
  const catStr = categories?.length ? `Use these exact category names: ${categories.join(', ')}` : `Create 6 creative, varied categories`;
  const subStr = subject ? `The overall theme is: "${subject}".` : `Use general knowledge topics suitable for a party.`;
  return `You are a Jeopardy game writer. ${subStr} ${catStr} for TWO rounds (Jeopardy and Double Jeopardy), plus one Final Jeopardy clue.

For each round, create 5 clues per category (values $200-$1000 for round 1, $400-$2000 for round 2), ordered easy to hard.

Return ONLY valid JSON in this exact format:
{
  "board": {
    "categories": ["CAT1","CAT2","CAT3","CAT4","CAT5","CAT6"],
    "clues": [
      [{"question":"...","answer":"..."},{"question":"...","answer":"..."},{"question":"...","answer":"..."},{"question":"...","answer":"..."},{"question":"...","answer":"..."}],
      ... (one array per category, 5 clues each, index 0=easiest)
    ]
  },
  "doubleBoard": {
    "categories": ["CAT1","CAT2","CAT3","CAT4","CAT5","CAT6"],
    "clues": [same structure]
  },
  "finalCategory": "FINAL CATEGORY NAME",
  "finalQuestion": {"question":"...","answer":"..."}
}

Clues should be written as Jeopardy statements (the answer is a question). Make them fun, clever, and appropriately difficult by tier.`;
}

// ─── Network info helper ───────────────────────────────────────────────────────
app.get('/api/network', (req, res) => {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  const ips = [];
  for (const iface of Object.values(nets)) {
    for (const net of iface) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  res.json({ ips });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎯 Jeopardy Engine running!`);
  console.log(`   Host board:  http://localhost:${PORT}`);
  console.log(`   Setup:       http://localhost:${PORT}/setup.html`);
  console.log(`   Players:     http://[your-IP]:${PORT}/player.html\n`);
});
