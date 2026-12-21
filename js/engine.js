// Thin UCI wrapper. `worker` needs postMessage(str) and an onmessage(ev) hook
// (a browser Worker, or a small adapter in Node tests).
import { terminalEval, toWhite } from "./analysis.js";
import { Chess } from "../vendor/chess.js";

export class Engine {
  constructor(worker) {
    this.worker = worker;
    this.listeners = new Set();
    worker.onmessage = (ev) => {
      const line = typeof ev === "string" ? ev : ev.data;
      for (const l of [...this.listeners]) l(String(line));
    };
  }

  send(cmd) {
    this.worker.postMessage(cmd);
  }

  waitFor(test) {
    return new Promise((resolve) => {
      const l = (line) => {
        if (test(line)) {
          this.listeners.delete(l);
          resolve(line);
        }
      };
      this.listeners.add(l);
    });
  }

  async init() {
    const ready = this.waitFor((l) => l === "uciok");
    this.send("uci");
    await ready;
    this.send("setoption name Hash value 32");
    const r = this.waitFor((l) => l === "readyok");
    this.send("isready");
    await r;
  }

  /** Evaluate one position to a fixed depth. Returns { cp, mate, best } from WHITE's point of view. */
  async evaluate(fen, depth) {
    const t = terminalEval(fen);
    if (t) return t;
    const turn = new Chess(fen).turn();
    let last = null;
    const onInfo = (line) => {
      if (!line.startsWith("info") || !line.includes(" score ")) return;
      if (line.includes("lowerbound") || line.includes("upperbound")) return;
      const m = line.match(/ score (cp|mate) (-?\d+)/);
      if (!m) return;
      const pv = line.match(/ pv (.+)$/);
      last = {
        cp: m[1] === "cp" ? parseInt(m[2], 10) : (parseInt(m[2], 10) > 0 ? 1 : -1) * (10000 - Math.abs(parseInt(m[2], 10))),
        mate: m[1] === "mate" ? parseInt(m[2], 10) : null,
        pv: pv ? pv[1].trim().split(/\s+/).slice(0, 6) : [],
      };
    };
    this.listeners.add(onInfo);
    const done = this.waitFor((l) => l.startsWith("bestmove"));
    this.send("position fen " + fen);
    this.send("go depth " + depth);
    const bm = await done;
    this.listeners.delete(onInfo);
    const best = bm.split(" ")[1];
    if (!last) last = { cp: 0, mate: null };
    const w = toWhite(last, turn);
    return { cp: w.cp, mate: w.mate, best: best && best !== "(none)" ? best : null, pv: last.pv || [] };
  }

  stop() {
    this.send("stop");
  }

  terminate() {
    try {
      this.worker.terminate && this.worker.terminate();
    } catch {}
  }
}

export async function analyzeGame(engine, startFen, plies, depth, onProgress, isCancelled) {
  const fens = [startFen, ...plies.map((p) => p.after)];
  const evals = [];
  for (let i = 0; i < fens.length; i++) {
    if (isCancelled && isCancelled()) return null;
    evals.push(await engine.evaluate(fens[i], depth));
    if (onProgress) onProgress(i + 1, fens.length, evals);
  }
  return evals;
}
