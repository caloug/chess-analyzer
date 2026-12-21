// "Explain with AI": a small LLM running in the browser (WebLLM / WebGPU).
// The model is only asked to put engine facts into words, never to find moves itself.
import { Chess } from "../vendor/chess.js";
import { formatEval } from "./analysis.js";

const WEBLLM_URL = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm";

export const MODELS = [
  { id: "Llama-3.2-1B-Instruct-q4f16_1-MLC", alt: "Llama-3.2-1B-Instruct-q4f32_1-MLC", label: "Llama 3.2 1B (~0.9 GB, fastest)" },
  { id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC", alt: "Qwen2.5-1.5B-Instruct-q4f32_1-MLC", label: "Qwen 2.5 1.5B (~1.6 GB)" },
  { id: "Qwen2.5-3B-Instruct-q4f16_1-MLC", alt: "Qwen2.5-3B-Instruct-q4f32_1-MLC", label: "Qwen 2.5 3B (~2.5 GB, best)" },
];

const NAMES = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };

let webllm = null;
let engine = null;
let loadedId = null;

export function webgpuAvailable() {
  return typeof navigator !== "undefined" && !!navigator.gpu;
}

export function isLoaded(id) {
  return engine && loadedId === id;
}

/** Download/load the model. onProgress({progress 0..1, text}). */
export async function loadModel(model, onProgress) {
  if (!webgpuAvailable()) throw new Error("This browser has no WebGPU. Try recent Chrome or Edge on a PC.");
  if (!webllm) webllm = await import(WEBLLM_URL);
  if (isLoaded(model.id) || isLoaded(model.alt)) return;
  const cb = (r) => onProgress && onProgress({ progress: r.progress || 0, text: r.text || "" });
  try {
    engine = await webllm.CreateMLCEngine(model.id, { initProgressCallback: cb });
    loadedId = model.id;
  } catch (e1) {
    // GPUs without shader-f16 need the f32 build
    engine = await webllm.CreateMLCEngine(model.alt, { initProgressCallback: cb });
    loadedId = model.alt;
  }
}

function pieceList(chess, color) {
  const out = [];
  for (const row of chess.board()) {
    for (const sq of row) {
      if (sq && sq.color === color) out.push((sq.type === "p" ? "" : sq.type.toUpperCase()) + sq.square);
    }
  }
  return out.join(" ");
}

function lineToSan(fen, uciMoves) {
  const g = new Chess(fen);
  const out = [];
  for (const u of uciMoves) {
    try {
      const m = g.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      if (!m) break;
      out.push(m.san);
    } catch {
      break;
    }
  }
  return out;
}

/** Build the grounded facts sheet for one move. */
export function buildFacts(ply, cls, evBefore, evAfter, ruleLines, headers) {
  const mover = ply.color === "w" ? "White" : "Black";
  const opp = ply.color === "w" ? "Black" : "White";
  const sign = ply.color === "w" ? 1 : -1;
  const fmt = (e) => formatEval({ cp: sign * e.cp, mate: e.mate == null ? null : sign * e.mate });
  const bestLine = lineToSan(ply.before, evBefore.pv || (evBefore.best ? [evBefore.best] : []));
  const replyLine = lineToSan(ply.after, evAfter.pv || (evAfter.best ? [evAfter.best] : []));
  const before = new Chess(ply.before);
  const moved = NAMES[ply.piece];
  const lines = [
    `Move played by ${mover}: ${ply.san} (a ${moved}${ply.captured ? ` capturing a ${NAMES[ply.captured]}` : ""}).`,
    `Engine verdict: ${cls.label.toUpperCase()}. Winning chances for ${mover} dropped by about ${Math.round(cls.loss)} percentage points.`,
    `Evaluation from ${mover}'s side (pawns, positive is good for ${mover}): before the move ${fmt(evBefore)}, after the move ${fmt(evAfter)}.`,
    `Position before the move. White: ${pieceList(before, "w")}. Black: ${pieceList(before, "b")}.`,
  ];
  if (bestLine.length) {
    const same = evBefore.best === ply.uci;
    lines.push(same ? `Engine's expected line from here (the move played is its first choice): ${bestLine.join(" ")}.` : `Engine's best line instead: ${bestLine.join(" ")}.`);
  }
  if (replyLine.length) lines.push(`After the move played, the engine's best continuation for ${opp} is: ${replyLine.join(" ")}.`);
  if (ruleLines && ruleLines.length && !["best", "good"].includes(cls.label)) lines.push(`Detected by simple rules: ${ruleLines.join(" ")}`);
  return lines.join("\n");
}

const SYSTEM = `You are a friendly chess coach explaining one move to an improving club player.
Rules:
- Use ONLY the facts you are given. Never invent moves, pieces, squares or tactics that are not in the facts.
- Refer to moves exactly as written in the facts.
- Say in plain words what went wrong (or what was good) and what to look for next time.
- 3 to 4 short sentences. No lists, no headings.`;

export async function explain(facts, onToken) {
  if (!engine) throw new Error("Model not loaded.");
  const stream = await engine.chat.completions.create({
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: facts + "\n\nExplain this move." },
    ],
    stream: true,
    temperature: 0.3,
    max_tokens: 230,
  });
  let text = "";
  for await (const chunk of stream) {
    const d = chunk.choices[0]?.delta?.content || "";
    if (d) {
      text += d;
      onToken && onToken(text);
    }
  }
  return text.trim();
}
