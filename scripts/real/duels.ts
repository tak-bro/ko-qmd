/**
 * duels.ts — top-1 duels: of two notes, which should the searcher open first.
 *
 * A pointwise 0-3 judge could not reach kappa 0.7 against the contrast labels, so a ranking change
 * is measured by its first result instead: for each query whose top-1 moved, the judge picks between
 * the old and the new note. Each duel is asked in both orders; only the same pick twice is a win,
 * anything else a tie, which cancels the judge's first-position bias. See pair.ts for the CLI.
 */

import { createHash } from "node:crypto";
import type { GoldQuery } from "./lib.js";
import type { Backend, RunFile } from "./run.js";

export const DUEL_RUBRIC = [
  "너는 개인 지식 베이스 검색의 평가자다. 질의를 친 사람(개발자나 그 에이전트)이 예전 노트를 찾고 있다.",
  "노트 A 와 노트 B 중 이 사람이 먼저 열어야 할 노트를 고른다. 노트 순서는 무작위다.",
  "",
  "질의가 찾는 대상(기능·결정·문제·도구)을 중심 주제로 다루는 노트가 이긴다. 질의가 제품이나 저장소 이름을 말하면 그것도 맞아야 한다.",
  "둘 다 대상을 다루면 더 직접 답하는 쪽이 이긴다.",
  "여러 주제를 나열한 글(주간 회고, compound·friction 보고, 노트 목록, 색인, MOC)은 대상을 실제로 설명하지 않으면 진다.",
  "질의 낱말이 많이 나온다는 것만으로는 이기지 않는다.",
  "둘 다 질의와 무관하거나 둘이 똑같이 맞으면 tie 다.",
  "",
  '응답은 JSON 하나다: {"winner": "A" | "B" | "tie"}.',
].join("\n");

export const DUEL_SCHEMA = { type: "object", properties: { winner: { type: "string", enum: ["A", "B", "tie"] } }, required: ["winner"] };

/** Short hash of the duel rubric: an edit starts a new duel file. */
export const DUEL_ID = createHash("sha256").update(DUEL_RUBRIC).digest("hex").slice(0, 8);

export type Verdict = "A" | "B" | "tie";

export function verdictOf(reply: unknown): Verdict | undefined {
  const w = (reply as { winner?: unknown } | null)?.winner;
  return w === "A" || w === "B" || w === "tie" ? w : undefined;
}

/** Two asks of the duel x vs y: forward shows x as A, backward shows y as A. Agreement wins, else tie. */
export function combine(forward: Verdict, backward: Verdict): "x" | "y" | "tie" {
  const f = forward === "A" ? "x" : forward === "B" ? "y" : "tie";
  const b = backward === "A" ? "y" : backward === "B" ? "x" : "tie";
  return f === b ? f : "tie";
}

/** The list a query's logged request would have returned. */
export const answerBackend = (q: GoldQuery): Backend => (q.group === "off" ? "off" : "on");

export interface Change { q: GoldQuery; before: string | undefined; after: string | undefined }

/**
 * Every query both runs answered, with its top-1 before and after (undefined = empty list).
 * A query missing from either run is left out: it was not measured, not tied.
 */
export function top1Changes(gold: readonly GoldQuery[], before: RunFile, after: RunFile): Change[] {
  return gold.flatMap(q => {
    const b = before.rows[q.id]?.lists[answerBackend(q)], a = after.rows[q.id]?.lists[answerBackend(q)];
    return b && a ? [{ q, before: b[0]?.file, after: a[0]?.file }] : [];
  });
}

/** +1 the new top-1 won, -1 the old one won, 0 tie or unchanged. A note beats an empty list. */
export function outcome(c: Change, winner: (x: string, y: string) => string | "tie"): number {
  if (c.before === c.after) return 0;
  if (c.before === undefined) return 1;
  if (c.after === undefined) return -1;
  const w = winner(c.before, c.after);
  return w === c.after ? 1 : w === c.before ? -1 : 0;
}

/** Order-free key of a duel: the two (file, content hash) sides sorted by file. */
export function duelKey(qid: string, x: { file: string; hash: string }, y: { file: string; hash: string }): string {
  const [p, r] = x.file < y.file ? [x, y] : [y, x];
  return `${qid}|${p.file}|${p.hash}|${r.file}|${r.hash}`;
}
