// Pure analysis logic: no DOM, no worker. Works in the browser and in Node.
import { Chess } from "../vendor/chess.js";

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const NAME = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };

export const LABELS = {
  best: { sym: "", text: "Best move", color: "#7fb069" },
  good: { sym: "", text: "Good", color: "#9fb4a0" },
  inaccuracy: { sym: "?!", text: "Inaccuracy", color: "#e6c84f" },
  mistake: { sym: "?", text: "Mistake", color: "#e8903c" },
  blunder: { sym: "??", text: "Blunder", color: "#d9534f" },
};

/** Win probability (0-100) from a centipawn score, same curve Lichess uses. */
export function winPercent(cp) {
  const c = Math.max(-1000, Math.min(1000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
}

/** Per-move accuracy (0-100) from the win% lost, Lichess formula. */
export function moveAccuracy(winLoss) {
  const a = 103.1668 * Math.exp(-0.04354 * winLoss) - 3.1669;
  return Math.max(0, Math.min(100, a + 1)); // +1 uncertainty bonus, as Lichess
}

export function formatEval(e) {
  if (e.mate != null) return (e.mate > 0 ? "#" : "#-") + Math.abs(e.mate);
  const v = e.cp / 100;
  return (v > 0 ? "+" : "") + v.toFixed(2);
}

/** Parse a PGN into a list of plies with fens. Throws on invalid PGN. */
export function parsePgn(pgn) {
  const game = new Chess();
  game.loadPgn(pgn.trim());
  const headers = game.getHeaders();
  const verbose = game.history({ verbose: true });
  if (verbose.length === 0) throw new Error("No moves found in this PGN.");
  const startFen = verbose[0].before;
  const plies = verbose.map((m, i) => ({
    i,
    san: m.san,
    uci: m.from + m.to + (m.promotion || ""),
    from: m.from,
    to: m.to,
    color: m.color,
    piece: m.piece,
    captured: m.captured || null,
    before: m.before,
    after: m.after,
  }));
  return { headers, startFen, plies };
}

/** Evaluation (white's point of view) of a position that has no legal moves. */
export function terminalEval(fen) {
  const g = new Chess(fen);
  if (g.isCheckmate()) {
    // side to move is mated
    return { cp: g.turn() === "w" ? -10000 : 10000, mate: 0, best: null };
  }
  if (g.isGameOver()) return { cp: 0, mate: null, best: null };
  return null;
}

/** Convert a side-to-move score into white's point of view. */
export function toWhite(score, turn) {
  const s = turn === "w" ? 1 : -1;
  return { cp: s * score.cp, mate: score.mate == null ? null : s * score.mate };
}

/**
 * Classify every move.
 * evals[i] = { cp, mate, best } for the position BEFORE ply i (white's point of view),
 * evals[plies.length] = final position.
 */
export function classifyGame(plies, evals) {
  return plies.map((p, i) => {
    const sign = p.color === "w" ? 1 : -1;
    const before = evals[i];
    const after = evals[i + 1];
    const wpBefore = winPercent(sign * before.cp);
    const wpAfter = winPercent(sign * after.cp);
    const loss = Math.max(0, wpBefore - wpAfter);
    let label;
    if (before.best && before.best === p.uci) label = "best";
    else if (loss < 5) label = "good";
    else if (loss < 10) label = "inaccuracy";
    else if (loss < 20) label = "mistake";
    else label = "blunder";
    return { label, loss, accuracy: moveAccuracy(loss), wpBefore, wpAfter };
  });
}

const MAT = { q: 9, r: 5, b: 3, n: 3 };
function nonPawnMaterial(fen) {
  let t = 0;
  for (const ch of fen.split(" ")[0]) t += MAT[ch.toLowerCase()] || 0;
  return t;
}

/** Phase of each ply: "opening" (first 10 moves), "endgame" (little material left), else "middlegame". */
export function phasesOf(plies) {
  let endgame = false;
  return plies.map((p, i) => {
    if (!endgame && nonPawnMaterial(p.before) <= 26) endgame = true;
    if (endgame) return "endgame";
    return i < 20 ? "opening" : "middlegame";
  });
}

export function phaseAccuracy(plies, classes) {
  const ph = phasesOf(plies);
  const out = { w: {}, b: {} };
  for (const c of ["w", "b"]) for (const k of ["opening", "middlegame", "endgame"]) out[c][k] = { sum: 0, n: 0 };
  plies.forEach((p, i) => {
    const o = out[p.color][ph[i]];
    o.sum += classes[i].accuracy;
    o.n++;
  });
  for (const c of ["w", "b"]) for (const k of Object.keys(out[c])) out[c][k] = out[c][k].n ? out[c][k].sum / out[c][k].n : null;
  return out;
}

export function summarize(plies, classes) {
  const out = {
    w: { acc: 0, n: 0, best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
    b: { acc: 0, n: 0, best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
  };
  plies.forEach((p, i) => {
    const s = out[p.color];
    s.n++;
    s.acc += classes[i].accuracy;
    s[classes[i].label]++;
  });
  for (const c of ["w", "b"]) out[c].acc = out[c].n ? out[c].acc / out[c].n : 0;
  return out;
}

// ---------- rules-based explanations ----------

function sanFor(fen, uci) {
  if (!uci) return null;
  try {
    const g = new Chess(fen);
    const m = g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    return m ? m.san : null;
  } catch {
    return null;
  }
}

/** Best net material the side to move can win with one capture (simple exchange check). */
function bestCapture(fen) {
  const g = new Chess(fen);
  let best = null;
  for (const m of g.moves({ verbose: true })) {
    if (!m.captured) continue;
    const gain0 = VALUE[m.captured];
    const g2 = new Chess(fen);
    g2.move(m.san);
    const recapture = g2.moves({ verbose: true }).some((r) => r.to === m.to && r.captured);
    const gain = recapture ? gain0 - VALUE[m.piece] : gain0;
    if (!best || gain > best.gain) best = { gain, move: m, recapture };
  }
  return best;
}

/**
 * Explain a move in words. Returns an array of short sentences.
 * before/after are the evaluations (white POV) around the move.
 */
export function explainMove(ply, cls, before, after) {
  const lines = [];
  const bestSan = sanFor(ply.before, before.best);
  const sign = ply.color === "w" ? 1 : -1;
  const label = cls.label;

  if (label === "best") {
    lines.push("This is the engine's top choice.");
    return lines;
  }
  if (label === "good") {
    lines.push(
      bestSan ? `A fine move. The engine slightly prefers ${bestSan}.` : "A fine move."
    );
    return lines;
  }

  // inaccuracy / mistake / blunder
  const mateBefore = before.mate != null ? sign * before.mate : null;
  const mateAfter = after.mate != null ? sign * after.mate : null;

  if (mateBefore != null && mateBefore > 0 && !(mateAfter != null && mateAfter > 0)) {
    lines.push(`You had a forced checkmate in ${mateBefore}${bestSan ? ` (${bestSan})` : ""} and missed it.`);
  } else if (mateAfter != null && mateAfter < 0) {
    lines.push(`This allows checkmate in ${Math.abs(mateAfter)}.`);
  }

  // does the move leave a piece to be taken for free?
  const reply = bestCapture(ply.after);
  // net of whatever this move itself captured, so ordinary trades are not flagged
  const wonByMove = ply.captured ? VALUE[ply.captured] : 0;
  const moverLeft = reply && reply.gain - wonByMove >= 2;
  if (moverLeft) {
    const m = reply.move;
    const sq = m.to;
    lines.push(
      `Your ${NAME[m.captured]} on ${sq} can be captured ${
        reply.recapture ? `by ${m.san}, and you lose material in the exchange` : `for free with ${m.san}`
      }.`
    );
  }

  // did it miss winning material?
  const win = bestCapture(ply.before);
  if (win && win.gain >= 3 && win.move.san !== ply.san && before.best === win.move.from + win.move.to + (win.move.promotion || "")) {
    lines.push(`You missed winning a ${NAME[win.move.captured]} with ${win.move.san}.`);
  }

  if (lines.length === 0) {
    if (bestSan) lines.push(`${bestSan} was stronger.`);
    lines.push("No simple tactical reason was detected, so this is more about position or plan.");
  } else if (bestSan && !lines.some((l) => l.includes(bestSan))) {
    lines.push(`Better was ${bestSan}.`);
  }
  return lines;
}
