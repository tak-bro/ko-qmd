/**
 * run.ts — replay every goldset query against the isolated index copy with this checkout's code.
 *
 *   tsx scripts/real/run.ts <label> [--backends off,on,bm25,vec] [--split dev|heldout]
 *
 * Backends (each keeps the top 10):
 *   off   the logged searches with rerank:false          on   the same with rerank:true
 *   bm25  the lex lines only, rerank:false               vec  the vec/hyde lines only, rerank:false
 * The logged request's own answer is `off` for a query in group off and `on` for group on.
 * No deadline is set: quality is measured, not the timeout fallback. The index is never refreshed,
 * and no query log is written (the SDK does not log). Writes REAL_DIR/runs/<label>.json; a rerun with
 * the same label resumes. Rerank scores are cached inside the index copy's llm_cache, keyed by
 * model, query and chunk text, so a code change in src/llm.ts's scoring needs a fresh prep.ts copy.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { openRealStore, readJson, realPath, yieldToLatencyBench, type GoldQuery } from "./lib.js";
import { existsSync } from "node:fs";

export type Backend = "off" | "on" | "bm25" | "vec";
export interface Hit { file: string; score: number; rerank?: number; rrf?: number }
export interface RunFile {
  label: string;
  commit: string;
  env: Record<string, string>;
  rows: Record<string, { lists: Partial<Record<Backend, Hit[]>>; ms: Partial<Record<Backend, number>> }>;
}

const argv = process.argv.slice(2);
const label = argv.find(a => !a.startsWith("--")) ?? "";
if (!/^[A-Za-z0-9._-]+$/.test(label)) {
  console.error("usage: tsx scripts/real/run.ts <label> [--backends off,on,bm25,vec] [--split dev|heldout]");
  process.exit(2);
}
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const backends = (flag("backends") ?? "off,on,bm25,vec").split(",") as Backend[];
const split = flag("split");

const gold = readJson<GoldQuery[]>(realPath("goldset.json")).filter(q => !split || q.split === split);
const out = realPath("runs", `${label}.json`);
mkdirSync(realPath("runs"), { recursive: true });
const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"]).toString().trim();
const dirty = execFileSync("git", ["status", "--porcelain", "src"]).toString().trim() ? "+dirty" : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QMD_RERANK") || k.startsWith("REAL_")) as [string, string][]);
const run: RunFile = existsSync(out) ? readJson<RunFile>(out) : { label, commit: commit + dirty, env, rows: {} };

const store = await openRealStore();
const save = (): void => writeFileSync(out, JSON.stringify(run), { mode: 0o600 });
let done = 0;
for (const q of gold) {
  const row = (run.rows[q.id] ??= { lists: {}, ms: {} });
  for (const b of backends) {
    if (row.lists[b]) continue;
    await yieldToLatencyBench();
    const started = Date.now();
    const auto = q.searches.find(s => s.type === "auto");
    const searches = q.searches.filter(s => b === "bm25" ? s.type === "lex" : b === "vec" ? s.type !== "lex" : true);
    let hits: Hit[] = [];
    const collections = q.collections ?? undefined;
    if (auto) {
      if (b === "bm25" || b === "vec") continue;
      const results = await store.search({ query: auto.query, collections, limit: 10, rerank: b === "on", explain: true });
      hits = results.map(r => ({ file: r.file, score: r.score, rerank: r.explain?.rerankScore, rrf: r.explain?.rrf.rank }));
    } else if (searches.length > 0) {
      const results = await store.search({
        queries: searches as never, collections, limit: 10, rerank: b === "on", explain: true,
      });
      hits = results.map(r => ({ file: r.file, score: r.score, rerank: r.explain?.rerankScore, rrf: r.explain?.rrf.rank }));
    }
    row.lists[b] = hits;
    row.ms[b] = Date.now() - started;
  }
  if (++done % 20 === 0) { save(); console.error(`${done}/${gold.length}`); }
}
save();
await store.close();
console.log(`RUN ${label} commit=${run.commit} n=${Object.keys(run.rows).length} -> ${out}`);
