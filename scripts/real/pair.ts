/**
 * pair.ts — top-1 duels between two runs, and the check of the duel judge.
 *
 *   tsx scripts/real/pair.ts sample [--n 40] [--force]                  # REAL_DIR/duel-sample-{tune,check}.json
 *   tsx scripts/real/pair.ts grade --judge <model> --set tune|check     # judge the contrast duels
 *   tsx scripts/real/pair.ts grade --judge <model> --before A --after B --split dev|heldout
 *   tsx scripts/real/pair.ts kappa [--judge <model>] --set tune|check   # judge vs REAL_DIR/duel-contrast-<set>.json
 *   tsx scripts/real/pair.ts report [--judge <model>] --before A --after B --split dev|heldout
 *
 * Contrast duels come from base's dev queries whose top-1 differs between off and on, or between bm25
 * and vec: real pairs a ranking change could swap. A query lands in one set only. Each sample row fixes
 * a shown order (first, second); the contrast labeler answers first|second|tie from the same text the
 * judge sees, without the judge's picks. Verdicts are cached in REAL_DIR/duels.<judge>.<DUEL_ID>.jsonl
 * by duelKey, so a rerun only asks new duels. Without --judge, kappa and report read REAL_DIR/duel-judge.txt
 * (written by hand after the kappa check). A judge named <model>+think runs with thinking on.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mulberry32, pairedBootstrap } from "../../src/bench/gate.js";
import { cohenKappa } from "../../src/bench/judge-metrics.js";
import { ollamaChat } from "../judge/ollama.js";
import { combine, DUEL_ID, DUEL_RUBRIC, DUEL_SCHEMA, duelKey, outcome, top1Changes, verdictOf, type Verdict } from "./duels.js";
import { loadNote, pairText } from "./labels.js";
import { readJson, readJsonl, realPath, yieldToLatencyBench, type GoldQuery } from "./lib.js";
import type { Backend, RunFile } from "./run.js";

const argv = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const fail = (msg: string): never => { console.error(msg); process.exit(2); };

type Pick = "first" | "second" | "tie";
interface SampleRow { id: string; qid: string; first: string; second: string; prompt: string }
interface DuelRow { key: string; judge: string; qid: string; x: string; y: string; fwd: Verdict; bwd: Verdict; win: string }

const loadRun = (label: string): RunFile => readJson<RunFile>(realPath("runs", `${label}.json`));
const duelPath = (judge: string): string => realPath(`duels.${judge.replace(/[^A-Za-z0-9._-]/g, "_")}.${DUEL_ID}.jsonl`);
const samplePath = (set: string): string => realPath(`duel-sample-${set}.json`);
const contrastPath = (set: string): string => realPath(`duel-contrast-${set}.json`);

const side = (label: string, t: ReturnType<typeof pairText>): string => `[${label}] 노트 경로: ${t.path}\n제목: ${t.title}\n\n${t.text}`;
const duelPrompt = (q: GoldQuery, a: string, b: string): string => {
  const ta = pairText(q, a), tb = pairText(q, b);
  return `질의:\n${ta.query}\n\n${side("A", ta)}\n\n${side("B", tb)}`;
};
const keyOf = (q: GoldQuery, x: string, y: string): string =>
  duelKey(q.id, { file: x, hash: loadNote(x).hash }, { file: y, hash: loadNote(y).hash });

async function grade(judge: string, duels: readonly { q: GoldQuery; x: string; y: string }[]): Promise<void> {
  const path = duelPath(judge);
  const done = new Set(readJsonl<DuelRow>(path).map(r => r.key));
  const todo = duels.filter(d => !done.has(keyOf(d.q, d.x, d.y)));
  console.error(`duel judge=${judge} duels=${duels.length} todo=${todo.length}`);
  const chat = ollamaChat({
    host: process.env.OLLAMA_HOST || "http://127.0.0.1:11434", model: judge.replace(/\+think$/, ""),
    schema: DUEL_SCHEMA, seed: 1, numCtx: 8192, think: judge.endsWith("+think"),
  });
  const ask = async (prompt: string): Promise<Verdict | undefined> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const v = verdictOf(JSON.parse(await chat(DUEL_RUBRIC, prompt)));
        if (v) return v;
      } catch (err) {
        if (attempt === 1) console.error(`duel failed: ${(err as Error).message.slice(0, 120)}`);
      }
    }
    return undefined;
  };
  const workers = Number(process.env.JUDGE_CONCURRENCY || 2);
  let next = 0, failed = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < todo.length) {
      const { q, x, y } = todo[next++]!;
      await yieldToLatencyBench();
      const fwd = await ask(duelPrompt(q, x, y));
      const bwd = fwd && await ask(duelPrompt(q, y, x));
      if (!fwd || !bwd) { failed++; continue; } // left unjudged: a rerun retries it, a tie would be made up
      const c = combine(fwd, bwd);
      const row: DuelRow = { key: keyOf(q, x, y), judge, qid: q.id, x, y, fwd, bwd, win: c === "x" ? x : c === "y" ? y : "tie" };
      appendFileSync(path, JSON.stringify(row) + "\n", { mode: 0o600 });
      if (next % 20 === 0) console.error(`${next}/${todo.length} ${((Date.now() - started) / next).toFixed(0)}ms/duel`);
    }
  }));
  console.log(`DUELED judge=${judge} new=${todo.length - failed} failed=${failed}`);
  if (failed) process.exit(2);
}

/** The judged winner of x vs y for a query: a file, or "tie". Exits on a duel nobody judged. */
function winners(judge: string): (q: GoldQuery, x: string, y: string) => string {
  const rows = new Map(readJsonl<DuelRow>(duelPath(judge)).map(r => [r.key, r.win]));
  return (q, x, y) => {
    const w = rows.get(keyOf(q, x, y));
    if (w === undefined) fail(`duel not judged by ${judge}; run pair.ts grade first`);
    return w!;
  };
}

function sample(gold: readonly GoldQuery[], n: number): void {
  for (const set of ["tune", "check"]) if (existsSync(samplePath(set)) && !argv.includes("--force")) fail(`${samplePath(set)} exists; --force replaces it and orphans its contrast labels`);
  const base = loadRun("base");
  const rand = mulberry32(20261205);
  const cands = gold.filter(q => q.split === "dev").flatMap(q => {
    const lists = base.rows[q.id]?.lists;
    const top = (b: Backend) => lists?.[b]?.[0]?.file;
    const options = ([["off", "on"], ["bm25", "vec"]] as const).map(([a, b]) => [top(a), top(b)] as const).filter(([x, y]) => x && y && x !== y);
    if (options.length === 0) return [];
    const [x, y] = options[Math.floor(rand() * options.length)]!;
    return [{ q, x: x!, y: y! }];
  });
  for (let i = cands.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [cands[i], cands[j]] = [cands[j]!, cands[i]!]; }
  if (cands.length < 2 * n) fail(`only ${cands.length} dev duels for two sets of ${n}`);
  for (const [set, part] of [["tune", cands.slice(0, n)], ["check", cands.slice(n, 2 * n)]] as const) {
    const rows: SampleRow[] = part.map((c, i) => {
      const [first, second] = rand() < 0.5 ? [c.x, c.y] : [c.y, c.x];
      return { id: `d${i + 1}`, qid: c.q.id, first, second, prompt: duelPrompt(c.q, first, second) };
    });
    writeFileSync(samplePath(set), JSON.stringify(rows, null, 1), { mode: 0o600 });
    console.log(`DUELSAMPLE set=${set} duels=${rows.length} from ${cands.length} dev queries with a split top-1`);
  }
}

function kappa(gold: readonly GoldQuery[], judge: string, set: string): void {
  const byId = new Map(gold.map(g => [g.id, g]));
  const rows = readJson<SampleRow[]>(samplePath(set));
  const contrast = readJson<Record<string, Pick>>(contrastPath(set));
  const cat = (p: Pick) => (p === "first" ? 0 : p === "second" ? 1 : 2);
  const winner = winners(judge);
  const a: number[] = [], b: number[] = [];
  for (const r of rows) {
    const c = contrast[r.id];
    if (c === undefined) continue;
    const w = winner(byId.get(r.qid)!, r.first, r.second);
    a.push(cat(c)); b.push(cat(w === r.first ? "first" : w === r.second ? "second" : "tie"));
  }
  if (a.length === 0) fail(`kappa: no duel in set ${set} has a contrast label`);
  const confusion = [0, 1, 2].map(i => [0, 1, 2].map(j => a.filter((x, k) => x === i && b[k] === j).length));
  // Direction: of the duels where both sides named a winner, how often the same one. The pass bar (plan).
  const decisive = a.flatMap((x, i) => (x !== 2 && b[i] !== 2 ? [x === b[i]] : []));
  const dir = decisive.filter(Boolean).length;
  console.log(`DUELKAPPA judge=${judge} rubric=${DUEL_ID} set=${set} duels=${a.length} cohen=${cohenKappa(a, b).toFixed(3)} exact=${(a.filter((x, i) => x === b[i]).length / a.length).toFixed(3)} decisive=${dir}/${decisive.length} dir=${decisive.length ? (dir / decisive.length).toFixed(3) : "n/a"}`);
  console.log("confusion (rows contrast first/second/tie, columns judge)");
  for (const r of confusion) console.log(r.join(" "));
}

function report(gold: readonly GoldQuery[], judge: string, beforeLabel: string, afterLabel: string, split: string): void {
  const changes = top1Changes(gold, loadRun(beforeLabel), loadRun(afterLabel));
  const winner = winners(judge);
  const results = changes.map(c => ({ c, d: outcome(c, (x, y) => winner(c.q, x, y)) }));
  for (const g of ["off", "on", "all"] as const) {
    const rs = results.filter(r => g === "all" || r.c.q.group === g);
    if (rs.length === 0) continue;
    const ci = pairedBootstrap(rs.map(r => r.d));
    const changed = rs.filter(r => r.c.before !== r.c.after).length;
    const win = rs.filter(r => r.d > 0).length, loss = rs.filter(r => r.d < 0).length;
    console.log(`PAIRWIN ${beforeLabel}->${afterLabel} judge=${judge} split=${split} group=${g} n=${rs.length} changed=${changed} win=${win} loss=${loss} tie=${changed - win - loss} net=${ci.mean.toFixed(4)} [${ci.lo.toFixed(4)}, ${ci.hi.toFixed(4)}]${ci.lo > 0 ? " IMPROVED" : ci.hi < 0 ? " WORSE" : " NOT-SHOWN"}`);
  }
  // Which dev queries moved, by id only: their text stays in REAL_DIR.
  if (split === "dev") for (const r of results) if (r.d !== 0) console.log(`DUEL ${r.c.q.id} group=${r.c.q.group} lang=${r.c.q.lang} ${r.d > 0 ? "after" : "before"}`);
}

const cmd = argv[0];
if (cmd === "sample" || cmd === "grade" || cmd === "kappa" || cmd === "report") {
  const gold = readJson<GoldQuery[]>(realPath("goldset.json"));
  const set = flag("set");
  if (set !== undefined && set !== "tune" && set !== "check") fail("--set tune|check");
  const judge = flag("judge") ?? (existsSync(realPath("duel-judge.txt")) ? readFileSync(realPath("duel-judge.txt"), "utf8").trim() : "");
  if (cmd === "sample") sample(gold, Number(flag("n", "40")));
  else if (!judge) fail("no judge: pass --judge or write REAL_DIR/duel-judge.txt after the kappa check");
  else if (cmd === "kappa") kappa(gold, judge, set ?? fail("--set tune|check is required"));
  else {
    const before = flag("before"), after = flag("after"), split = flag("split");
    if (cmd === "grade" && set) {
      const byId = new Map(gold.map(g => [g.id, g]));
      await grade(judge, readJson<SampleRow[]>(samplePath(set)).map(r => ({ q: byId.get(r.qid)!, x: r.first, y: r.second })));
    } else {
      if (!before || !after || (split !== "dev" && split !== "heldout")) fail(`usage: pair.ts ${cmd} --before A --after B --split dev|heldout`);
      const scoped = gold.filter(q => q.split === split);
      if (cmd === "grade") {
        const changes = top1Changes(scoped, loadRun(before!), loadRun(after!));
        await grade(judge, changes.flatMap(c => (c.before && c.after && c.before !== c.after ? [{ q: c.q, x: c.before, y: c.after }] : [])));
      } else report(scoped, judge, before!, after!, split!);
    }
  }
} else {
  fail("usage: tsx scripts/real/pair.ts sample|grade|kappa|report");
}
