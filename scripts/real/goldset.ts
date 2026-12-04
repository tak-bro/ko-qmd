/**
 * goldset.ts — the real-query goldset, built from the snapshot of the query log in REAL_DIR/logs.
 *
 *   tsx scripts/real/goldset.ts            # writes REAL_DIR/goldset.json, prints the split
 *
 * A goldset query is one distinct `searches` list among rows whose role is not replay, probe or
 * canary. Its collections, limit and rerank come from its newest row. Near-duplicate queries form a
 * cluster (single-link over token-set Jaccard >= TOKEN_JACCARD or character-trigram Jaccard >=
 * TRIGRAM_JACCARD), and whole clusters go to dev (60%) or held-out (40%), so no held-out query has a
 * near twin in dev. The split depends only on the queries and SEED.
 */

import { writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { mulberry32 } from "../../src/bench/gate.js";
import { langOf, queryText, readJsonl, REAL_DIR, realPath, type GoldQuery, type LogRow } from "./lib.js";

export const SEED = 20261204;
export const DEV_SHARE = 0.6;
export const TOKEN_JACCARD = 0.5;
export const TRIGRAM_JACCARD = 0.6;

const tokens = (text: string): Set<string> =>
  new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1));

const trigrams = (text: string): Set<string> => {
  const t = text.toLowerCase().replace(/\s+/g, " ").trim();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
};

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
};

export interface GoldInput { id: string; text: string }

/** Cluster id per query: connected components of the near-duplicate relation. */
export function clusterQueries(inputs: readonly GoldInput[]): number[] {
  const parent = inputs.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  const feats = inputs.map(q => ({ tok: tokens(q.text), tri: trigrams(q.text) }));
  for (let i = 0; i < inputs.length; i++) {
    for (let j = i + 1; j < inputs.length; j++) {
      const a = feats[i]!, b = feats[j]!;
      if (jaccard(a.tok, b.tok) >= TOKEN_JACCARD || jaccard(a.tri, b.tri) >= TRIGRAM_JACCARD) parent[find(j)] = find(i);
    }
  }
  const ids = new Map<number, number>();
  return inputs.map((_, i) => {
    const root = find(i);
    if (!ids.has(root)) ids.set(root, ids.size);
    return ids.get(root)!;
  });
}

/** Seeded cluster-level split: whole clusters, in a shuffled order, go to dev until it holds `share` of the queries. */
export function splitClusters(clusters: readonly number[], seed = SEED, share = DEV_SHARE): ("dev" | "heldout")[] {
  const sizes = new Map<number, number>();
  for (const c of clusters) sizes.set(c, (sizes.get(c) ?? 0) + 1);
  const order = [...sizes.keys()];
  const rand = mulberry32(seed);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const target = Math.round(clusters.length * share);
  const dev = new Set<number>();
  let count = 0;
  for (const c of order) {
    const size = sizes.get(c)!;
    if (count + size > target) continue; // never overshoot; a smaller cluster further on fills the gap
    dev.add(c);
    count += size;
  }
  return clusters.map(c => (dev.has(c) ? "dev" : "heldout"));
}

export function buildGoldset(rows: readonly LogRow[]): GoldQuery[] {
  const byKey = new Map<string, LogRow>();
  for (const r of rows) {
    const role = r.client?.role ?? null;
    if (role === "replay" || role === "probe" || role === "canary") continue;
    if (!Array.isArray(r.searches) || r.searches.length === 0) continue;
    byKey.set(JSON.stringify(r.searches), r);
  }
  const picked = [...byKey.entries()].map(([key, row]) => ({
    row, key, id: "q" + createHash("sha256").update(key).digest("hex").slice(0, 8),
  }));
  const clusters = clusterQueries(picked.map(p => ({ id: p.id, text: queryText(p.row.searches!) })));
  const splits = splitClusters(clusters);
  return picked.map((p, i) => ({
    id: p.id,
    searches: p.row.searches!,
    collections: p.row.collections,
    limit: p.row.limit,
    group: p.row.rerank === false ? "off" : "on",
    rerank: p.row.rerank,
    lang: langOf(p.row.searches!),
    split: splits[i]!,
    cluster: clusters[i]!,
  }));
}

function main(): void {
  const dir = realPath("logs");
  const rows = readdirSync(dir).filter(f => f.endsWith(".jsonl")).sort().flatMap(f => readJsonl<LogRow>(realPath("logs", f)));
  const gold = buildGoldset(rows);
  mkdirSync(REAL_DIR, { recursive: true });
  writeFileSync(realPath("goldset.json"), JSON.stringify(gold, null, 1) + "\n", { mode: 0o600 });
  const sizes = new Map<number, number>();
  for (const q of gold) sizes.set(q.cluster, (sizes.get(q.cluster) ?? 0) + 1);
  console.log(`goldset n=${gold.length} clusters=${sizes.size} largest=${Math.max(...sizes.values())}`);
  for (const split of ["dev", "heldout"] as const) {
    const qs = gold.filter(q => q.split === split);
    const n = (pred: (q: GoldQuery) => boolean) => qs.filter(pred).length;
    console.log(`${split} n=${qs.length} off=${n(q => q.group === "off")} on=${n(q => q.group === "on")} en=${n(q => q.lang === "en")} mixed=${n(q => q.lang === "mixed")} ko=${n(q => q.lang === "ko")}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
