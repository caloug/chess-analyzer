import { Chess } from "../vendor/chess.js";
import { parsePgn, classifyGame, summarize, phaseAccuracy, explainMove, formatEval, winPercent, LABELS } from "./analysis.js";
import { Engine, analyzeGame } from "./engine.js";
import { MODELS, webgpuAvailable, loadModel, buildFacts, explain as aiExplain } from "./ai.js";

const $ = (id) => document.getElementById(id);
const PIECE_SETS = {
  cburnett: "Classic (Lichess default)",
  chessnut: "Chessnut",
  merida: "Merida",
  rhosgfx: "RhosGFX",
  totoy: "Totoy",
};
function loadSet() {
  try {
    const v = localStorage.getItem("pieceSet");
    if (v && PIECE_SETS[v]) return v;
  } catch {}
  return "cburnett";
}
let pieceSet = loadSet();

const state = {
  game: null, // { headers, startFen, plies }
  evals: null, // evals[i] for position i
  classes: null,
  ply: 0, // number of plies played (0 = start position)
  flipped: false,
  engine: null,
  cancelled: false,
  running: false,
  aiCache: new Map(),
  aiBusy: false,
  retry: null, // { i, sel, busy, solved, showAnswer, msg }
};

// ---------- board ----------
function fenAt(ply) {
  if (!state.game) return new Chess().fen();
  return ply === 0 ? state.game.startFen : state.game.plies[ply - 1].after;
}

function sqName(file, rank) {
  return "abcdefgh"[file] + (rank + 1);
}

// ---------- animations ----------
const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
function animOn() {
  try {
    return !reduceMotion && localStorage.getItem("anim") !== "off";
  } catch {
    return !reduceMotion;
  }
}

function pieceMap(chess) {
  const m = {};
  for (const row of chess.board()) for (const sq of row) if (sq) m[sq.square] = sq.color + sq.type;
  return m;
}

function sqXY(name) {
  const file = "abcdefgh".indexOf(name[0]);
  const rank = parseInt(name[1], 10) - 1;
  return [state.flipped ? 7 - file : file, state.flipped ? rank : 7 - rank];
}

/** Slide moved pieces from their old square, fade out captured ones. */
function animateBoard(prev, next) {
  const board = $("board");
  const size = board.clientWidth / 8;
  const appeared = Object.keys(next).filter((s) => prev[s] !== next[s]);
  const gone = Object.keys(prev).filter((s) => prev[s] !== next[s]);
  if (appeared.length === 0 || appeared.length > 4) return;
  const freeGone = new Set(gone);
  for (const to of appeared) {
    const code = next[to];
    const [tx, ty] = sqXY(to);
    let best = null, bestD = 99;
    for (const from of freeGone) {
      if (prev[from] !== code) continue;
      const [fx, fy] = sqXY(from);
      const d = Math.abs(fx - tx) + Math.abs(fy - ty);
      if (d < bestD) { bestD = d; best = from; }
    }
    const el = board.querySelector(`[data-sq="${to}"] .pc`);
    if (!el) continue;
    if (best) {
      freeGone.delete(best);
      const [fx, fy] = sqXY(best);
      const dist = Math.hypot(fx - tx, fy - ty);
      el.parentElement.style.zIndex = 5;
      el.animate(
        [{ transform: `translate(${(fx - tx) * size}px, ${(fy - ty) * size}px)` }, { transform: "translate(0,0)" }],
        { duration: 110 + dist * 25, easing: "cubic-bezier(.2,.8,.3,1)" }
      ).onfinish = () => (el.parentElement.style.zIndex = "");
    } else {
      el.animate([{ transform: "scale(.2)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }], { duration: 180, easing: "ease-out" });
    }
  }
  // pieces that vanished without being moved (captured): fade a ghost out
  for (const from of freeGone) {
    const sqEl = board.querySelector(`[data-sq="${from}"]`);
    if (!sqEl) continue;
    const g = document.createElement("img");
    g.className = "pc ghost";
    g.src = `pieces/${pieceSet}/${prev[from][0]}${prev[from][1].toUpperCase()}.svg`;
    sqEl.appendChild(g);
    g.animate([{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(.5)" }], { duration: 220, easing: "ease-in" }).onfinish = () => g.remove();
  }
}

function shakeBoard() {
  if (!animOn()) return;
  $("board").animate(
    [{ transform: "translateX(0)" }, { transform: "translateX(-7px)" }, { transform: "translateX(7px)" }, { transform: "translateX(-4px)" }, { transform: "translateX(0)" }],
    { duration: 300 }
  );
}

function flashBoard() {
  if (!animOn()) return;
  $("board").animate([{ boxShadow: "0 0 0 0 rgba(127,176,105,.9)" }, { boxShadow: "0 0 0 14px rgba(127,176,105,0)" }], { duration: 550, easing: "ease-out" });
}

function displayFen() {
  if (state.retry) return state.game.plies[state.retry.i].before;
  return fenAt(state.ply);
}

function renderBoard() {
  const board = $("board");
  const chess = new Chess(displayFen());
  const r = state.retry;
  const last = !r && state.ply > 0 ? state.game.plies[state.ply - 1] : null;
  const targets = new Set(r && r.sel ? chess.moves({ square: r.sel, verbose: true }).map((m) => m.to) : []);
  const html = [];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const file = state.flipped ? 7 - f : f;
      const rank = state.flipped ? r : 7 - r;
      const name = sqName(file, rank);
      const piece = chess.get(name);
      const light = (file + rank) % 2 === 1;
      const hl = last && (last.from === name || last.to === name);
      const isSel = r && r.sel === name;
      const isTarget = targets.has(name);
      let inner = "";
      if (piece) inner += `<img class="pc" draggable="false" alt="" src="pieces/${pieceSet}/${piece.color}${piece.type.toUpperCase()}.svg">`;
      if (f === 7) inner += `<span class="coord r">${rank + 1}</span>`;
      if (r === 7) inner += `<span class="coord f">${"abcdefgh"[file]}</span>`;
      if (isTarget) inner += `<span class="dot${piece ? " cap" : ""}"></span>`;
      if (last && last.to === name && state.classes) {
        const c = state.classes[state.ply - 1].label;
        if (c !== "best" && c !== "good") inner += `<span class="badge" style="background:${LABELS[c].color}">${LABELS[c].sym}</span>`;
      }
      html.push(`<div class="sq ${light ? "l" : "d"}${hl || isSel ? " hl" : ""}" data-sq="${name}">${inner}</div>`);
    }
  }
  const nextMap = pieceMap(chess);
  board.innerHTML = html.join("");
  if (animOn() && state.prevMap && state.prevFlipped === state.flipped && state.prevSet === pieceSet) animateBoard(state.prevMap, nextMap);
  state.prevMap = nextMap;
  state.prevFlipped = state.flipped;
  state.prevSet = pieceSet;
  renderArrow();
  renderEvalBar();
  renderPlayers();
}

function squareCenter(name) {
  const file = "abcdefgh".indexOf(name[0]);
  const rank = parseInt(name[1], 10) - 1;
  const x = state.flipped ? 7 - file : file;
  const y = state.flipped ? rank : 7 - rank;
  return [x + 0.5, y + 0.5];
}

function renderArrow() {
  const svg = $("arrows");
  svg.innerHTML = "";
  if (state.retry) {
    if (!state.retry.showAnswer) return;
  } else if (!state.classes || state.ply === 0) return;
  const i = state.retry ? state.retry.i : state.ply - 1;
  const c = state.classes[i].label;
  if (!state.retry && (c === "best" || c === "good")) return;
  const best = state.evals[i].best;
  if (!best) return;
  const [x1, y1] = squareCenter(best.slice(0, 2));
  const [x2, y2] = squareCenter(best.slice(2, 4));
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const hx = x2 - ux * 0.32, hy = y2 - uy * 0.32;
  svg.innerHTML =
    `<line x1="${x1}" y1="${y1}" x2="${hx}" y2="${hy}" stroke="#7fb069" stroke-width="0.17" stroke-linecap="round" opacity="0.9"/>` +
    `<polygon points="${x2},${y2} ${hx - uy * 0.2},${hy + ux * 0.2} ${hx + uy * 0.2},${hy - ux * 0.2}" fill="#7fb069" opacity="0.9"/>`;
}

function renderEvalBar() {
  const bar = $("evalbar");
  bar.classList.toggle("flipped", state.flipped);
  let wp = 50, txt = "0.00";
  const shown = state.retry ? state.retry.i : state.ply;
  if (state.evals && state.evals[shown]) {
    const e = state.evals[shown];
    wp = winPercent(e.cp);
    txt = formatEval(e);
  }
  $("evalfill").style.height = wp + "%";
  $("evaltext").textContent = txt;
}

function renderPlayers() {
  const h = state.game ? state.game.headers : {};
  const w = h.White || "White", b = h.Black || "Black";
  const wl = `<span><b>${esc(w)}</b>${h.WhiteElo ? " (" + esc(h.WhiteElo) + ")" : ""} ⬜</span>`;
  const bl = `<span><b>${esc(b)}</b>${h.BlackElo ? " (" + esc(h.BlackElo) + ")" : ""} ⬛</span>`;
  const [top, bottom] = state.flipped ? [wl, bl] : [bl, wl];
  $("topPlayer").innerHTML = top + (h.Result && !state.flipped ? `<span>${esc(h.Result)}</span>` : "");
  $("bottomPlayer").innerHTML = bottom + (h.Result && state.flipped ? `<span>${esc(h.Result)}</span>` : "");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- explanation + move list ----------
function renderRetry() {
  const r = state.retry;
  const p = state.game.plies[r.i];
  const who = p.color === "w" ? "White" : "Black";
  const num = Math.floor(r.i / 2) + 1;
  const orig = `${num}${p.color === "w" ? "." : "..."} ${p.san} ${LABELS[state.classes[r.i].label].sym}`;
  const bestSan = r.showAnswer ? bestSanFor(r.i) : null;
  $("explain").innerHTML =
    `<div class="t">Retry: find a better move for ${who}</div>` +
    `<div style="color:var(--muted)">In the game you played ${esc(orig)}. Click a piece, then a square.</div>` +
    `<div class="rmsg ${r.solved ? "ok" : ""}">${r.msg ? esc(r.msg) : ""}${bestSan ? ` Best was ${esc(bestSan)}.` : ""}</div>` +
    `<div class="rrow"><button id="rtAnswer" ${r.showAnswer ? "disabled" : ""}>Show answer</button><button id="rtExit">Back to game</button></div>`;
}

function bestSanFor(i) {
  const u = state.evals[i].best;
  if (!u) return null;
  try {
    const g = new Chess(state.game.plies[i].before);
    const m = g.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    return m ? m.san : null;
  } catch {
    return null;
  }
}

function startRetry() {
  if (!state.classes || state.ply === 0) return;
  const i = state.ply - 1;
  state.retry = { i, sel: null, busy: false, solved: false, showAnswer: false, msg: "" };
  state.flipped = state.game.plies[i].color === "b";
  renderAll();
}

function exitRetry() {
  if (!state.retry) return;
  state.ply = state.retry.i + 1;
  state.retry = null;
  renderAll();
}

async function retryClick(sq) {
  const r = state.retry;
  if (!r || r.busy || r.solved) return;
  const ply = state.game.plies[r.i];
  const g = new Chess(ply.before);
  if (r.sel && r.sel !== sq) {
    const mv = g.moves({ square: r.sel, verbose: true }).find((m) => m.to === sq && (!m.promotion || m.promotion === "q"));
    if (mv) return retryTry(mv);
  }
  const pc = g.get(sq);
  r.sel = pc && pc.color === g.turn() && r.sel !== sq ? sq : null;
  renderBoard();
}

async function retryTry(mv) {
  const r = state.retry;
  const ply = state.game.plies[r.i];
  const uci = mv.from + mv.to + (mv.promotion || "");
  r.sel = null;
  r.busy = true;
  r.msg = "Checking…";
  renderBoard();
  renderRetry();
  try {
    const before = state.evals[r.i];
    let loss = 0;
    if (uci === ply.uci) {
      loss = state.classes[r.i].loss; // same as the game move: reuse its rating
    } else if (uci !== before.best) {
      const ev = await getEngine().evaluate(mv.after, parseInt($("depth").value, 10));
      const sign = ply.color === "w" ? 1 : -1;
      loss = Math.max(0, winPercent(sign * before.cp) - winPercent(sign * ev.cp));
    }
    if (!state.retry || state.retry !== r) return;
    if (loss < 5) {
      r.solved = true;
      flashBoard();
      r.msg = uci === before.best ? `✓ ${mv.san} is the engine's top move.` : `✓ ${mv.san} is a good move too.`;
    } else {
      shakeBoard();
      r.msg = `✗ ${mv.san} still gives away about ${Math.round(loss)}% winning chances. Try again.`;
    }
  } catch (err) {
    r.msg = "Check failed: " + (err.message || err);
  } finally {
    r.busy = false;
    if (state.retry === r) {
      renderBoard();
      renderRetry();
    }
  }
}

function renderExplain() {
  if (state.retry) return renderRetry();
  const box = $("explain");
  if (!state.game) {
    box.innerHTML = '<div class="t">No game loaded</div>Paste a PGN and press Analyze.';
    return;
  }
  if (state.ply === 0) {
    box.innerHTML = '<div class="t">Start position</div>Use ◀ ▶ or the arrow keys to step through the game.';
    return;
  }
  const i = state.ply - 1;
  const p = state.game.plies[i];
  const num = Math.floor(i / 2) + 1;
  const title = `${num}${p.color === "w" ? "." : "..."} ${p.san}`;
  if (!state.classes || !state.evals[i + 1] || !state.evals[i]) {
    box.innerHTML = `<div class="t">${esc(title)}</div>Not analysed yet.`;
    return;
  }
  const c = state.classes[i];
  const L = LABELS[c.label];
  const lines = explainMove(p, c, state.evals[i], state.evals[i + 1]);
  box.innerHTML =
    `<div class="t"><span style="color:${L.color}">${esc(title)}${L.sym ? " " + L.sym : ""}</span> <span style="color:var(--muted);font-weight:400">${L.text}</span>` +
    `<span class="ev">${formatEval(state.evals[i + 1])}</span></div><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` +
    (["inaccuracy", "mistake", "blunder"].includes(c.label) ? `<button id="rtStart" class="small">↻ Retry this move</button>` : "");
}

function renderMoves() {
  const wrap = $("moves");
  if (!state.game) return;
  const plies = state.game.plies;
  const firstColor = plies[0].color;
  const rows = [];
  let i = 0;
  const cell = (k) => {
    if (k >= plies.length) return "<div></div>";
    const c = state.classes && state.classes[k];
    const L = c ? LABELS[c.label] : null;
    return `<div class="m${state.ply === k + 1 ? " cur" : ""}" data-ply="${k + 1}"><span>${esc(plies[k].san)}</span><span class="s" style="color:${L ? L.color : "inherit"}">${L ? L.sym : ""}</span></div>`;
  };
  if (firstColor === "b") {
    rows.push(`<div class="mv"><div class="num">1</div><div></div>${cell(0)}</div>`);
    i = 1;
  }
  for (; i < plies.length; i += 2) {
    const n = Math.floor((i + (firstColor === "b" ? 1 : 0)) / 2) + 1;
    rows.push(`<div class="mv"><div class="num">${n}</div>${cell(i)}${cell(i + 1)}</div>`);
  }
  wrap.innerHTML = rows.join("");
  const cur = wrap.querySelector(".cur");
  if (cur) cur.scrollIntoView({ block: "nearest" });
}

function renderSummary() {
  if (!state.classes) return;
  const s = summarize(state.game.plies, state.classes);
  const h = state.game.headers;
  const row = (name, d) =>
    `<div class="n">${esc(name)}</div><div>${d.acc.toFixed(0)}%</div><div>${d.best}</div><div style="color:${LABELS.inaccuracy.color}">${d.inaccuracy}</div><div style="color:${LABELS.mistake.color}">${d.mistake}</div><div style="color:${LABELS.blunder.color}">${d.blunder}</div>`;
  $("summary").innerHTML =
    `<div></div><div class="h">Accuracy</div><div class="h">Best</div><div class="h">Inacc.</div><div class="h">Mistakes</div><div class="h">Blunders</div>` +
    row(h.White || "White", s.w) +
    row(h.Black || "Black", s.b);

  const ph = phaseAccuracy(state.game.plies, state.classes);
  const pc = (v) => (v == null ? "–" : v.toFixed(0) + "%");
  const prow = (name, d) => `<div class="n">${esc(name)}</div><div>${pc(d.opening)}</div><div>${pc(d.middlegame)}</div><div>${pc(d.endgame)}</div>`;
  $("phases").innerHTML =
    `<div></div><div class="h">Opening</div><div class="h">Middlegame</div><div class="h">Endgame</div>` +
    prow(h.White || "White", ph.w) +
    prow(h.Black || "Black", ph.b);

  const key = [];
  state.classes.forEach((c, i) => {
    if (c.label === "blunder" || c.label === "mistake") key.push(i);
  });
  key.sort((a, b) => state.classes[b].loss - state.classes[a].loss);
  const top = key.slice(0, 8).sort((a, b) => a - b);
  $("moments").innerHTML = top.length
    ? `<div class="h">Key moments</div>` +
      top
        .map((i) => {
          const p = state.game.plies[i];
          const c = state.classes[i];
          const num = Math.floor(i / 2) + 1;
          return `<div class="km" data-ply="${i + 1}"><span>${num}${p.color === "w" ? "." : "..."} ${esc(p.san)} <b style="color:${LABELS[c.label].color}">${LABELS[c.label].sym}</b></span><span style="color:var(--muted)">−${Math.round(c.loss)}%</span></div>`;
        })
        .join("")
    : `<div class="h">No mistakes or blunders found.</div>`;
}

function drawGraph() {
  const cv = $("graph");
  const ctx = cv.getContext("2d");
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#1c1b19";
  ctx.fillRect(0, 0, W, H);
  if (!state.evals) return;
  const n = state.evals.length;
  const x = (i) => (n === 1 ? 0 : (i / (n - 1)) * W);
  const y = (i) => H - (winPercent(state.evals[i].cp) / 100) * H;
  ctx.beginPath();
  ctx.moveTo(0, H);
  for (let i = 0; i < n; i++) ctx.lineTo(x(i), y(i));
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fillStyle = "#d9d6d0";
  ctx.fill();
  ctx.strokeStyle = "#555";
  ctx.beginPath();
  ctx.moveTo(0, H / 2);
  ctx.lineTo(W, H / 2);
  ctx.stroke();
  if (state.classes) {
    state.classes.forEach((c, i) => {
      if (c.label === "mistake" || c.label === "blunder" || c.label === "inaccuracy") {
        ctx.fillStyle = LABELS[c.label].color;
        ctx.beginPath();
        ctx.arc(x(i + 1), y(i + 1), c.label === "blunder" ? 3.5 : 2.5, 0, 7);
        ctx.fill();
      }
    });
  }
  ctx.strokeStyle = "#7fb069";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x(state.ply), 0);
  ctx.lineTo(x(state.ply), H);
  ctx.stroke();
  ctx.lineWidth = 1;
}

function renderAi() {
  const out = $("aiOut");
  out.classList.remove("err");
  const ready = state.classes && state.ply > 0 && !state.retry;
  $("aiBtn").disabled = !ready || state.aiBusy;
  out.textContent = ready && state.aiCache.has(state.ply) ? state.aiCache.get(state.ply) : "";
}

async function aiExplainCurrent() {
  if (state.aiBusy || !state.classes || state.ply === 0) return;
  const ply = state.ply;
  const i = ply - 1;
  const model = MODELS[$("aiModel").selectedIndex];
  const out = $("aiOut");
  state.aiBusy = true;
  $("aiBtn").disabled = true;
  out.classList.remove("err");
  out.textContent = "";
  try {
    if (!webgpuAvailable()) throw new Error("This browser has no WebGPU. Use a recent Chrome or Edge on a computer.");
    $("aiProg").hidden = false;
    await loadModel(model, ({ progress, text }) => {
      $("aiProgBar").style.width = Math.round(progress * 100) + "%";
      $("aiProgText").textContent = text || "Loading model…";
    });
    $("aiProg").hidden = true;
    const p = state.game.plies[i];
    const rules = explainMove(p, state.classes[i], state.evals[i], state.evals[i + 1]);
    const facts = buildFacts(p, state.classes[i], state.evals[i], state.evals[i + 1], rules, state.game.headers);
    const text = await aiExplain(facts, (t) => {
      if (state.ply === ply) out.textContent = t;
    });
    state.aiCache.set(ply, text);
    if (state.ply === ply) out.textContent = text;
  } catch (err) {
    $("aiProg").hidden = true;
    if (state.ply === ply) {
      out.classList.add("err");
      out.textContent = "AI failed: " + (err.message || err);
    }
  } finally {
    state.aiBusy = false;
    $("aiBtn").disabled = !(state.classes && state.ply > 0);
  }
}

function renderAll() {
  renderBoard();
  renderExplain();
  renderAi();
  renderMoves();
  drawGraph();
}

function goto(ply) {
  if (!state.game) return;
  state.retry = null;
  state.ply = Math.max(0, Math.min(state.game.plies.length, ply));
  renderAll();
}

// ---------- analysis ----------
function showError(msg) {
  const e = $("error");
  e.hidden = !msg;
  e.textContent = msg || "";
}

function getEngine() {
  if (state.engine) return state.engine;
  const worker = new Worker("engine/stockfish-19-lite-single.js");
  state.engine = new Engine(worker);
  return state.engine;
}

async function analyze() {
  if (state.running) return;
  showError("");
  let game;
  try {
    game = parsePgn($("pgn").value);
  } catch (err) {
    showError("Could not read this PGN: " + (err.message || err));
    return;
  }
  state.game = game;
  state.evals = null;
  state.classes = null;
  state.aiCache = new Map();
  state.ply = 0;
  $("resultPanel").hidden = true;
  $("movesPanel").hidden = false;
  renderAll();

  const depth = parseInt($("depth").value, 10);
  state.running = true;
  state.cancelled = false;
  $("analyze").disabled = true;
  $("cancel").hidden = false;
  $("progress").hidden = false;
  try {
    const engine = getEngine();
    if (!engine.ready) {
      $("progtext").textContent = "Loading engine…";
      await engine.init();
      engine.ready = true;
    }
    const evals = await analyzeGame(
      engine,
      game.startFen,
      game.plies,
      depth,
      (done, total, partial) => {
        $("progbar").style.width = (done / total) * 100 + "%";
        $("progtext").textContent = `Analysing position ${done} / ${total}`;
        state.evals = partial.slice();
        if (state.ply < partial.length) renderEvalBar();
      },
      () => state.cancelled
    );
    if (evals) {
      state.evals = evals;
      state.classes = classifyGame(game.plies, evals);
      $("resultPanel").hidden = false;
      renderSummary();
      // jump to the first big mistake, if any
      const first = state.classes.findIndex((c) => c.label === "blunder" || c.label === "mistake");
      state.ply = first >= 0 ? first + 1 : 0;
      renderAll();
    }
  } catch (err) {
    showError("Analysis failed: " + (err.message || err));
  } finally {
    state.running = false;
    $("analyze").disabled = false;
    $("cancel").hidden = true;
    $("progress").hidden = true;
  }
}

function cancel() {
  state.cancelled = true;
  if (state.engine) state.engine.stop();
}

// ---------- wiring ----------
MODELS.forEach((m) => $("aiModel").add(new Option(m.label, m.id)));
$("aiModel").selectedIndex = 1;
$("aiBtn").onclick = aiExplainCurrent;
$("analyze").onclick = analyze;
$("cancel").onclick = cancel;
$("sample").onclick = () => {
  $("pgn").value = `[Event "Opera Game"]
[White "Paul Morphy"]
[Black "Duke of Brunswick and Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;
};
$("bStart").onclick = () => goto(0);
$("bPrev").onclick = () => goto(state.ply - 1);
$("bNext").onclick = () => goto(state.ply + 1);
$("bEnd").onclick = () => state.game && goto(state.game.plies.length);
for (const [k, v] of Object.entries(PIECE_SETS)) $("pieceSet").add(new Option(v, k));
$("pieceSet").value = pieceSet;
$("pieceSet").onchange = () => {
  pieceSet = $("pieceSet").value;
  try {
    localStorage.setItem("pieceSet", pieceSet);
  } catch {}
  renderBoard();
};
$("animToggle").checked = animOn();
document.body.classList.toggle("noanim", !animOn());
$("animToggle").onchange = () => {
  try {
    localStorage.setItem("anim", $("animToggle").checked ? "on" : "off");
  } catch {}
  document.body.classList.toggle("noanim", !$("animToggle").checked);
};
$("bFlip").onclick = () => {
  state.flipped = !state.flipped;
  renderAll();
};
$("board").onclick = (ev) => {
  const el = ev.target.closest("[data-sq]");
  if (el && state.retry) retryClick(el.dataset.sq);
};
$("explain").onclick = (ev) => {
  const id = ev.target.id;
  if (id === "rtStart") startRetry();
  else if (id === "rtExit") exitRetry();
  else if (id === "rtAnswer" && state.retry) {
    state.retry.showAnswer = true;
    renderBoard();
    renderRetry();
  }
};
$("moments").onclick = (ev) => {
  const el = ev.target.closest("[data-ply]");
  if (el) goto(parseInt(el.dataset.ply, 10));
};
$("moves").onclick = (ev) => {
  const el = ev.target.closest("[data-ply]");
  if (el) goto(parseInt(el.dataset.ply, 10));
};
$("graph").onclick = (ev) => {
  if (!state.evals) return;
  const r = ev.target.getBoundingClientRect();
  const frac = (ev.clientX - r.left) / r.width;
  goto(Math.round(frac * (state.evals.length - 1)));
};
document.addEventListener("keydown", (ev) => {
  if (ev.target.tagName === "TEXTAREA" || ev.target.tagName === "SELECT") return;
  if (ev.key === "ArrowLeft") goto(state.ply - 1);
  else if (ev.key === "ArrowRight") goto(state.ply + 1);
  else if (ev.key === "Home") goto(0);
  else if (ev.key === "End" && state.game) goto(state.game.plies.length);
  else if (ev.key === "f" || ev.key === "F") $("bFlip").click();
});

renderAll();
