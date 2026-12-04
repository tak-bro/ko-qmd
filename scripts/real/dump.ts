/**
 * dump.ts — candidate features for offline ranking experiments on the dev split only.
 *
 *   QMD_RERANK_CASCADE=0 tsx scripts/real/dump.ts [--depth 60]
 *
 * For each dev query, runs the logged searches once with rerank on, explain on and a candidate
 * window of --depth, and keeps every candidate's per-list ranks and backend scores and its reranker
 * score. Writes REAL_DIR/dump-dev.json. Held-out queries are never dumped, so no experiment can see them.
 */

import { writeFileSync } from "node:fs";
import { openRealStore, readJson, realPath, yieldToLatencyBench, type GoldQuery } from "./lib.js";

const argv = process.argv.slice(2);
const i = argv.indexOf("--depth");
const depth = i === -1 ? 60 : Number(argv[i + 1]);

export interface DumpCandidate {
  file: string;
  rrfRank: number;
  rerank: number;
  lists: { source: string; queryType: string; query: string; rank: number; score: number; weight: number; multiplier: number }[];
}
export interface DumpRow { id: string; candidates: DumpCandidate[] }

const gold = readJson<GoldQuery[]>(realPath("goldset.json")).filter(q => q.split === "dev");
const store = await openRealStore();
const rows: DumpRow[] = [];
for (const q of gold) {
  await yieldToLatencyBench();
  const auto = q.searches.find(s => s.type === "auto");
  const common = { collections: q.collections ?? undefined, limit: depth, candidateLimit: depth, rerank: true, explain: true };
  const results = auto
    ? await store.search({ query: auto.query, ...common })
    : await store.search({ queries: q.searches as never, ...common });
  rows.push({
    id: q.id,
    candidates: results.map(r => ({
      file: r.file,
      rrfRank: r.explain?.rrf.rank ?? 0,
      rerank: r.explain?.rerankScore ?? 0,
      lists: (r.explain?.rrf.contributions ?? []).map(c => ({
        source: c.source, queryType: c.queryType, query: c.query, rank: c.rank, score: c.backendScore, weight: c.weight, multiplier: c.multiplier ?? 1,
      })),
    })),
  });
  if (rows.length % 25 === 0) console.error(`${rows.length}/${gold.length}`);
}
writeFileSync(realPath("dump-dev.json"), JSON.stringify(rows), { mode: 0o600 });
await store.close();
console.log(`DUMP dev n=${rows.length} depth=${depth}`);
