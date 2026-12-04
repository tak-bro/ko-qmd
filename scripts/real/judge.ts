/**
 * judge.ts — pool, label and check relevance grades for the real-query goldset.
 *
 *   tsx scripts/real/judge.ts pool                         # pool sizes per split
 *   tsx scripts/real/judge.ts sample [--n 200]             # REAL_DIR/sample.json: dev pairs for contrast labels
 *   tsx scripts/real/judge.ts grade --judge <ollama model> [--pairs sample|pool] [--split dev|heldout]
 *   tsx scripts/real/judge.ts kappa --judge <ollama model>  # judge vs REAL_DIR/contrast.json on the sample
 *
 * The pool of a query is the union of every run's lists in REAL_DIR/runs (top 10 of each backend). A
 * pair is judged alone (pointwise): the judge sees the query's searches, the note's path, title and an
 * excerpt, never a rank, a score or another document. A grade is stored once per (judge, query, note,
 * content hash) in REAL_DIR/labels.<judge>.jsonl, so adding a run only grades the new pairs.
 * The contrast labels (REAL_DIR/contrast.json) are made from sample.json by a second labeler who sees
 * the same text and none of the judge's grades. The sample holds dev queries only.
 * All calls go to the local Ollama (OLLAMA_HOST, default http://127.0.0.1:11434).
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { mulberry32 } from "../../src/bench/gate.js";
import { ollamaChat } from "../judge/ollama.js";
import { readJson, readJsonl, realPath, yieldToLatencyBench, type GoldQuery } from "./lib.js";
import { buildPool, kappaLines, labelPath, pairText, RUBRIC, SCHEMA, userPrompt, type Label } from "./labels.js";
import type { RunFile } from "./run.js";

const argv = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};

async function grade(judge: string, pairs: readonly { q: GoldQuery; file: string }[]): Promise<void> {
  const path = labelPath(judge);
  const done = new Set(readJsonl<Label>(path).map(l => `${l.qid}|${l.file}|${l.hash}`));
  const chat = ollamaChat({ host: process.env.OLLAMA_HOST || "http://127.0.0.1:11434", model: judge, schema: SCHEMA, seed: 1, numCtx: 8192 });
  const todo = pairs.filter(p => { const t = pairText(p.q, p.file); return !done.has(`${p.q.id}|${p.file}|${t.hash}`); });
  console.error(`grade judge=${judge} pairs=${pairs.length} todo=${todo.length}`);
  const workers = Number(process.env.JUDGE_CONCURRENCY || 2);
  let next = 0, failed = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < todo.length) {
      const { q, file } = todo[next++]!;
      await yieldToLatencyBench();
      const t = pairText(q, file);
      let grade: number | undefined;
      for (let attempt = 0; attempt < 2 && grade === undefined; attempt++) {
        try {
          const parsed = JSON.parse(await chat(RUBRIC, userPrompt(t))) as { grade?: unknown };
          if (Number.isInteger(parsed.grade) && (parsed.grade as number) >= 0 && (parsed.grade as number) <= 3) grade = parsed.grade as number;
        } catch (err) {
          if (attempt === 1) console.error(`grade failed: ${(err as Error).message.slice(0, 120)}`);
        }
      }
      if (grade === undefined) { failed++; continue; } // left unlabeled: a rerun retries it, a zero would be a made-up grade
      appendFileSync(path, JSON.stringify({ judge, qid: q.id, file, hash: t.hash, grade } satisfies Label) + "\n", { mode: 0o600 });
      if (next % 100 === 0) console.error(`${next}/${todo.length} ${((Date.now() - started) / next).toFixed(0)}ms/pair`);
    }
  }));
  console.log(`GRADED judge=${judge} new=${todo.length - failed} failed=${failed}`);
  if (failed) process.exit(2);
}

/** Dev pairs for contrast labels: per sampled query, the top 2 of the logged answer plus 3 random pool pairs. */
function sample(gold: readonly GoldQuery[], n: number): void {
  const dev = gold.filter(q => q.split === "dev");
  const rand = mulberry32(20261204);
  const order = [...dev];
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j]!, order[i]!]; }
  const base = readJson<RunFile>(realPath("runs", "base.json"));
  const pool = new Map<string, string[]>();
  for (const { q, file } of buildPool(gold)) pool.set(q.id, [...(pool.get(q.id) ?? []), file]);
  const picked: { id: string; q: GoldQuery; file: string }[] = [];
  for (const q of order) {
    if (picked.length >= n) break;
    const lists = base.rows[q.id]?.lists ?? {};
    const top = (q.group === "off" ? lists.off : lists.on)?.slice(0, 2).map(h => h.file) ?? [];
    const rest = (pool.get(q.id) ?? []).filter(f => !top.includes(f));
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [rest[i], rest[j]] = [rest[j]!, rest[i]!]; }
    const take = [...top, ...rest.slice(0, 3)];
    for (let i = take.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [take[i], take[j]] = [take[j]!, take[i]!]; }
    for (const file of take) picked.push({ id: `p${picked.length + 1}`, q, file });
  }
  const rows = picked.map(p => ({ id: p.id, qid: p.q.id, file: p.file, prompt: userPrompt(pairText(p.q, p.file)), hash: pairText(p.q, p.file).hash }));
  writeFileSync(realPath("sample.json"), JSON.stringify(rows, null, 1), { mode: 0o600 });
  console.log(`SAMPLE pairs=${rows.length} queries=${new Set(rows.map(r => r.qid)).size}`);
}

const cmd = argv[0];
if (cmd === "pool" || cmd === "sample" || cmd === "grade" || cmd === "kappa") {
  const gold = readJson<GoldQuery[]>(realPath("goldset.json"));
  const split = flag("split");
  if (cmd === "pool") {
    for (const s of ["dev", "heldout"] as const) {
      const p = buildPool(gold.filter(q => q.split === s));
      console.log(`${s} pairs=${p.length} per-query=${(p.length / gold.filter(q => q.split === s).length).toFixed(1)}`);
    }
  } else if (cmd === "sample") {
    sample(gold, Number(flag("n", "200")));
  } else if (cmd === "grade") {
    const judge = flag("judge")!;
    const scoped = gold.filter(q => !split || q.split === split);
    const pairs = flag("pairs", "pool") === "sample"
      ? readJson<{ qid: string; file: string }[]>(realPath("sample.json")).map(s => ({ q: gold.find(q => q.id === s.qid)!, file: s.file }))
      : buildPool(scoped);
    await grade(judge, pairs);
  } else console.log(kappaLines(flag("judge")!));
} else if (cmd) {
  console.error("usage: tsx scripts/real/judge.ts pool|sample|grade|kappa");
  process.exit(2);
}
