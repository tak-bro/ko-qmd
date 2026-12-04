/**
 * lib.ts — shared pieces of the real-query evaluation (scripts/real/).
 *
 * Everything the evaluation reads or writes lives in REAL_DIR (default tmp/real, gitignored):
 * queries, labels and note paths are private and never leave that directory.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createStore, type QMDStore } from "../../src/index.js";

const YAML = createRequire(import.meta.url)("yaml") as { parse(text: string): unknown };

export const REAL_DIR = process.env.REAL_DIR || join(process.cwd(), "tmp", "real");
export const realPath = (...parts: string[]): string => join(REAL_DIR, ...parts);

export type Search = { type: string; query: string };

export interface GoldQuery {
  id: string;
  searches: Search[];
  collections: string[] | null;
  limit: number;
  /** Logged rerank: false → "off"; true, timed out, or left to the daemon default (on) → "on". */
  group: "off" | "on";
  rerank: boolean | "timeout" | null;
  lang: "en" | "mixed" | "ko";
  split: "dev" | "heldout";
  /** Queries that are near-duplicates of each other share a cluster and never straddle the split. */
  cluster: number;
}

export interface LogRow {
  searches?: Search[];
  collections: string[] | null;
  limit: number;
  rerank: boolean | "timeout" | null;
  client?: { role?: string | null };
}

const HANGUL = /[가-힣]/;

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as T);
}

export function langOf(searches: readonly Search[]): GoldQuery["lang"] {
  const text = searches.map(s => s.query).join(" ");
  const hangul = HANGUL.test(text);
  const latin = /[A-Za-z]{2,}/.test(text);
  return hangul && latin ? "mixed" : hangul ? "ko" : "en";
}

/** The text of a query's sub-queries, each once, in order. */
export function queryText(searches: readonly Search[]): string {
  return [...new Set(searches.map(s => s.query.trim()))].join(" | ");
}

const latencyBenchRunning = (): boolean => {
  try {
    execFileSync("pgrep", ["-f", "bench-replay[.]mjs"], { stdio: "pipe" });
    return true;
  } catch {
    return false; // pgrep exit 1: nothing matches
  }
};

let overlapLogged = 0;
/**
 * Another checkout's latency bench (scripts/bench-replay.mjs) shares this GPU. REAL_YIELD=1 waits
 * while it runs. Otherwise the work goes on and the overlap is appended to REAL_DIR/gpu-activity.log
 * (at most once a minute), so either side can drop the latency it measured in those minutes.
 */
export async function yieldToLatencyBench(): Promise<void> {
  if (process.env.REAL_YIELD === "1") {
    while (latencyBenchRunning()) await new Promise(r => setTimeout(r, 15_000));
    return;
  }
  if (Date.now() - overlapLogged < 60_000) return;
  if (!latencyBenchRunning()) return;
  overlapLogged = Date.now();
  appendFileSync(realPath("gpu-activity.log"), `${new Date().toISOString()} overlap pid=${process.pid} ${process.argv.slice(2).join(" ")}\n`);
}

/** Opens the isolated index copy with the models the real config names. Never opens the real index. */
export async function openRealStore(): Promise<QMDStore> {
  const dbPath = realPath("index.sqlite");
  if (!existsSync(dbPath)) throw new Error(`no index copy at ${dbPath}; run scripts/real/prep.ts`);
  const configDir = process.env.QMD_CONFIG_DIR_REAL || join(homedir(), ".config", "qmd");
  const config = YAML.parse(readFileSync(join(configDir, "index.yml"), "utf8")) as {
    collections: Record<string, { path: string; pattern?: string; ignore?: string[] }>;
    models?: { embed?: string; rerank?: string; generate?: string };
  };
  // The models the index was built with, unless a model override is set (the A/B runs).
  const models = {
    embed: process.env.REAL_EMBED_MODEL || config.models?.embed,
    rerank: process.env.REAL_RERANK_MODEL || config.models?.rerank,
    generate: config.models?.generate,
  };
  return createStore({ dbPath, config: { collections: config.collections, models } as never });
}
