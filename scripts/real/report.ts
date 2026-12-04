/**
 * report.ts — numbers for the real-query evaluation.
 *
 *   tsx scripts/real/report.ts --run base --split dev               # one run: per-group rates
 *   tsx scripts/real/report.ts --before base --after x --split dev  # paired change, bootstrap
 *   tsx scripts/real/report.ts --before base --after x --split heldout   # also prints TARGET lines
 *
 * A query's answer is what its logged request would have returned: the run's `off` list for group
 * off, `on` for group on. Correct = a grade-3 note (the note the searcher should open first).
 * Answerable = the pool holds at least one grade-3 note; the other queries are counted as no-answer
 * and left out of every rate. Grade >= 2 as correct is reported next to it as a sensitivity.
 *   wrong@1  answerable queries whose first result is not correct
 *   miss@5   answerable queries with no correct note in the top 5
 * Change is after - before per query, paired; the interval is a 10,000-draw paired bootstrap over
 * queries. An interval holding 0 is not an improvement. The judge must have an entry in
 * judge.txt (written by hand after the kappa check); a pool pair without a label is an error.
 */

import { existsSync, readFileSync } from "node:fs";
import { pairedBootstrap } from "../../src/bench/gate.js";
import { readJson, readJsonl, realPath, type GoldQuery } from "./lib.js";
import { buildPool, kappaLines, labelPath, pairText, setPath, type Label } from "./labels.js";
import type { Backend, RunFile } from "./run.js";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const split = flag("split");
if (split !== "dev" && split !== "heldout") { console.error("--split dev|heldout is required"); process.exit(2); }

const judge = process.env.REAL_JUDGE || (existsSync(realPath("judge.txt")) ? readFileSync(realPath("judge.txt"), "utf8").trim() : "");
if (!judge) { console.error("no judge: set REAL_JUDGE or write REAL_DIR/judge.txt after the kappa check"); process.exit(2); }

const gold = readJson<GoldQuery[]>(realPath("goldset.json")).filter(q => q.split === split);
const grades = new Map(readJsonl<Label>(labelPath(judge)).map(l => [`${l.qid}|${l.file}|${l.hash}`, l.grade]));

/** Grade of every pool note of a query. Throws on a pair nobody labelled. */
const pool = new Map<string, Map<string, number>>();
{
  let missing = 0;
  for (const { q, file } of buildPool(gold)) {
    const g = grades.get(`${q.id}|${file}|${pairText(q, file).hash}`);
    if (g === undefined) { missing++; continue; }
    if (!pool.has(q.id)) pool.set(q.id, new Map());
    pool.get(q.id)!.set(file, g);
  }
  if (missing) { console.error(`${missing} pool pairs have no label by ${judge}; run judge.ts grade first`); process.exit(2); }
}

interface Outcome { q: GoldQuery; answerable: boolean; right1: boolean; hit5: boolean }

const loadRun = (label: string): RunFile => readJson<RunFile>(realPath("runs", `${label}.json`));

function outcomes(run: RunFile, minGrade: number): Outcome[] {
  return gold.flatMap(q => {
    const backend: Backend = q.group === "off" ? "off" : "on";
    const list = run.rows[q.id]?.lists[backend];
    if (!list) return [];
    const g = pool.get(q.id) ?? new Map<string, number>();
    const correct = (file: string) => (g.get(file) ?? 0) >= minGrade;
    return [{
      q,
      answerable: [...g.values()].some(x => x >= minGrade),
      right1: list[0] ? correct(list[0].file) : false,
      hit5: list.slice(0, 5).some(h => correct(h.file)),
    }];
  });
}

const groups = ["off", "on", "all"] as const;
const inGroup = (o: Outcome, g: (typeof groups)[number]) => g === "all" || o.q.group === g;
const pct = (n: number, d: number) => (d === 0 ? "n/a" : (n / d).toFixed(4));

function summary(label: string, os: Outcome[], minGrade: number): void {
  for (const g of groups) {
    const a = os.filter(o => inGroup(o, g) && o.answerable);
    const wrong = a.filter(o => !o.right1).length;
    const miss = a.filter(o => !o.hit5).length;
    const all = os.filter(o => inGroup(o, g)).length;
    console.log(`RUN ${label} split=${split} grade>=${minGrade} group=${g} n=${all} answerable=${a.length} no-answer=${all - a.length} wrong@1=${wrong} (${pct(wrong, a.length)}) miss@5=${miss} (${pct(miss, a.length)})`);
  }
}

/** Kappa on every contrast set present (tune, then the held-back v). Absent before the kappa step: the rates are still worth reading. */
const printKappa = () => { for (const set of ["", "v"]) if (existsSync(setPath("contrast", set))) console.log(kappaLines(judge, set)); };

const runLabel = flag("run");
const beforeLabel = flag("before"), afterLabel = flag("after");
if (runLabel) {
  printKappa();
  for (const minGrade of [3, 2]) summary(runLabel, outcomes(loadRun(runLabel), minGrade), minGrade);
} else if (beforeLabel && afterLabel) {
  const before = loadRun(beforeLabel), after = loadRun(afterLabel);
  if (split === "dev") printKappa();
  for (const minGrade of [3, 2]) {
    const b = new Map(outcomes(before, minGrade).map(o => [o.q.id, o]));
    const a = outcomes(after, minGrade);
    summary(beforeLabel, [...b.values()], minGrade);
    summary(afterLabel, a, minGrade);
    for (const g of groups) {
      const pairs = a.filter(o => inGroup(o, g) && o.answerable && b.has(o.q.id));
      for (const [name, key] of [["right@1", "right1"], ["hit@5", "hit5"]] as const) {
        if (pairs.length === 0) continue;
        const d = pairs.map(o => Number(o[key]) - Number(b.get(o.q.id)![key]));
        const ci = pairedBootstrap(d);
        const gained = d.filter(x => x > 0).length, lost = d.filter(x => x < 0).length;
        console.log(`BOOTSTRAP grade>=${minGrade} group=${g} n=${pairs.length} ${name} delta=${ci.mean.toFixed(4)} [${ci.lo.toFixed(4)}, ${ci.hi.toFixed(4)}] gained=${gained} lost=${lost}${ci.lo > 0 ? " IMPROVED" : ci.hi < 0 ? " WORSE" : " NOT-SHOWN"}`);
      }
    }
    if (minGrade === 3) {
      for (const g of groups) {
        const bw = outcomes(before, 3).filter(o => inGroup(o, g) && o.answerable);
        const aw = a.filter(o => inGroup(o, g) && o.answerable);
        for (const [name, key] of [["wrong@1", "right1"], ["miss@5", "hit5"]] as const) {
          const rb = bw.filter(o => !o[key]).length / Math.max(1, bw.length);
          const ra = aw.filter(o => !o[key]).length / Math.max(1, aw.length);
          console.log(`TARGET group=${g} ${name} before=${rb.toFixed(4)} goal=${(rb / 10).toFixed(4)} after=${ra.toFixed(4)} ${ra <= rb / 10 + 1e-9 ? "MET" : "NOT MET"}`);
        }
      }
    }
  }
  if (split === "dev") {
    // Which dev queries moved, by id only: their text stays in REAL_DIR.
    const b = new Map(outcomes(before, 3).map(o => [o.q.id, o]));
    for (const o of outcomes(after, 3)) {
      const was = b.get(o.q.id);
      if (!was || !o.answerable || was.right1 === o.right1) continue;
      console.log(`MOVED ${o.q.id} group=${o.q.group} lang=${o.q.lang} right@1 ${was.right1 ? 1 : 0}->${o.right1 ? 1 : 0}`);
    }
  }
} else {
  console.error("usage: report.ts (--run <label> | --before <label> --after <label>) --split dev|heldout");
  process.exit(2);
}
