/**
 * labels.ts — pooling, excerpts, the rubric and label files behind the real-query evaluation.
 *
 * See judge.ts for how pairs are labelled and report.ts for how labels become numbers.
 */

import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { cohenKappa, weightedKappa } from "../../src/bench/judge-metrics.js";
import { readJson, readJsonl, realPath, type GoldQuery, type Search } from "./lib.js";
import type { RunFile } from "./run.js";

const HEAD_CHARS = 800;
const WINDOW_CHARS = 600;
const POOL_DEPTH = 10;

export const RUBRIC = [
  "너는 개인 지식 베이스 검색의 관련도 평가자다. 질의를 친 사람(개발자나 그 에이전트)이 예전 노트를 찾고 있다.",
  "노트 하나를 보고 질의에 대한 관련도를 0~3 으로 매긴다. 다른 노트는 보지 않는다.",
  "검색 결과 노트는 대부분 0 이나 1 이다. 2 는 드물고 3 은 더 드물다.",
  "",
  "먼저 질의가 찾는 대상(기능·결정·문제·도구 하나)을 정한다. 질의가 제품이나 저장소 이름을 말하면 그 이름도 대상의 일부다.",
  "그다음 아래 순서대로 보고, 처음 맞는 줄의 점수를 준다.",
  "",
  "1. 노트가 여러 주제를 나열한 글이다(주간 회고, compound·friction 보고, 노트 목록, 색인, 계획 지도·MOC, 개념 묶음 페이지).",
  "   질의 대상이 그 안에 나오면 1, 아니면 0. 이런 글에는 2 나 3 을 주지 않는다.",
  "2. 노트의 중심 주제(제목과 첫 단락)가 바로 그 대상이다. 제품과 기능이 둘 다 맞는다. → 3",
  "3. 중심 주제는 다르지만, 본문의 한 절 이상이 그 대상을 직접 설명해 질의의 답 일부가 된다. → 2",
  "   낱말이 한두 번 지나가듯 나오는 것은 여기에 들지 않는다.",
  "4. 같은 제품의 다른 기능이거나, 다른 제품의 비슷한 주제거나, 질의 낱말 일부만 겹친다. → 1",
  "5. 그 밖에는 0.",
  "",
  "질의 낱말이 노트에 나온다는 사실만으로 1 을 넘지 않는다. 같은 제품이라는 사실만으로도 1 을 넘지 않는다.",
  "한국어와 영어 표현이 달라도 가리키는 대상이 같으면 같은 것으로 본다.",
  "",
  '응답은 JSON 하나다: {"grade": 0~3}.',
].join("\n");

export const SCHEMA = { type: "object", properties: { grade: { type: "integer", minimum: 0, maximum: 3 } }, required: ["grade"] };

/** The 0-3 grade in a judge reply, or undefined when the reply has none: a missing grade is left unlabeled, never made up. */
export function gradeOf(reply: unknown): number | undefined {
  const g = (reply as { grade?: unknown } | null)?.grade;
  return Number.isInteger(g) && (g as number) >= 0 && (g as number) <= 3 ? g as number : undefined;
}

export interface Label { judge: string; qid: string; file: string; hash: string; grade: number }

export interface DocRow { title: string; body: string; hash: string }

const Database = createRequire(import.meta.url)("better-sqlite3") as new (path: string, opts?: { readonly?: boolean }) => {
  prepare(sql: string): { get(...a: unknown[]): unknown };
};
let docStmt: { get(...a: unknown[]): unknown } | undefined;
const noteStatement = () => (docStmt ??= new Database(realPath("index.sqlite"), { readonly: true }).prepare(
  "SELECT d.title AS title, c.doc AS body, d.hash AS hash FROM documents d JOIN content c ON c.hash = d.hash WHERE d.active = 1 AND 'qmd://' || d.collection || '/' || d.path = ?",
));
export function loadNote(file: string): DocRow {
  const row = noteStatement().get(file) as DocRow | undefined;
  if (!row) throw new Error("note not in the index copy");
  return row;
}

/** Head of the note after its frontmatter, plus the window that shares most distinct query tokens. */
export function excerpt(body: string, query: string): string {
  const text = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const head = text.slice(0, HEAD_CHARS);
  const rest = text.slice(HEAD_CHARS);
  if (rest.length < 100) return head;
  const toks = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1))];
  const lower = rest.toLowerCase();
  let best = -1, bestScore = 0;
  for (let at = 0; at < rest.length; at += 200) {
    const w = lower.slice(at, at + WINDOW_CHARS);
    const s = toks.filter(t => w.includes(t)).length;
    if (s > bestScore) { bestScore = s; best = at; }
  }
  return best >= 0 ? `${head}\n\n[…]\n${rest.slice(best, best + WINDOW_CHARS)}` : head;
}

export function pairText(q: { searches: Search[] }, file: string): { query: string; title: string; path: string; text: string; hash: string } {
  const note = loadNote(file);
  const query = q.searches.map(s => `${s.type}: ${s.query}`).join("\n");
  return { query, title: note.title, path: file.replace("qmd://", ""), text: excerpt(note.body, q.searches.map(s => s.query).join(" ")), hash: note.hash };
}

export const userPrompt = (p: ReturnType<typeof pairText>): string =>
  `질의:\n${p.query}\n\n노트 경로: ${p.path}\n제목: ${p.title}\n\n${p.text}`;

/** Every (query, note) pair in the runs' top lists, in a fixed order. */
export function buildPool(gold: readonly GoldQuery[]): { q: GoldQuery; file: string }[] {
  const runs = readdirSync(realPath("runs")).filter(f => f.endsWith(".json")).sort().map(f => readJson<RunFile>(realPath("runs", f)));
  return gold.flatMap(q => {
    const files = new Set<string>();
    for (const run of runs) {
      for (const list of Object.values(run.rows[q.id]?.lists ?? {})) list?.slice(0, POOL_DEPTH).forEach(h => files.add(h.file));
    }
    return [...files].sort().map(file => ({ q, file }));
  });
}

/** Short hash of the rubric: a rubric edit starts a new label file instead of mixing grades from two rubrics. */
export const RUBRIC_ID = createHash("sha256").update(RUBRIC).digest("hex").slice(0, 8);
export const labelPath = (judge: string, rubric = RUBRIC_ID): string => realPath(`labels.${judge.replace(/[^A-Za-z0-9._-]/g, "_")}.${rubric}.jsonl`);

/** A contrast set: REAL_DIR/sample[-set].json + contrast[-set].json. "" is the tuning set, "v" the held-back check. */
export const setPath = (kind: "sample" | "contrast", set = ""): string => realPath(`${kind}${set ? `-${set}` : ""}.json`);


export interface KappaReport { pairs: number; weighted: number; cohen: number; exact: number; confusion: number[][] }

/** Judge vs a contrast set's labels on its sample (dev pairs only). */
export function kappaReport(judge: string, set = "", rubric = RUBRIC_ID): KappaReport {
  const sampleRows = readJson<{ id: string; qid: string; file: string; hash: string }[]>(setPath("sample", set));
  const contrast = readJson<Record<string, number>>(setPath("contrast", set));
  const labels = new Map(readJsonl<Label>(labelPath(judge, rubric)).map(l => [`${l.qid}|${l.file}|${l.hash}`, l.grade]));
  const a: number[] = [], b: number[] = [];
  for (const s of sampleRows) {
    const g = labels.get(`${s.qid}|${s.file}|${s.hash}`);
    const c = contrast[s.id];
    if (g === undefined || c === undefined) continue;
    a.push(c); b.push(g);
  }
  if (a.length === 0) throw new Error("kappa: no sample pair has both a judge grade and a contrast label");
  return {
    pairs: a.length, weighted: weightedKappa(a, b), cohen: cohenKappa(a, b),
    exact: a.filter((x, i) => x === b[i]).length / a.length,
    confusion: [0, 1, 2, 3].map(i => [0, 1, 2, 3].map(j => a.filter((x, k) => x === i && b[k] === j).length)),
  };
}

export function kappaLines(judge: string, set = "", rubric = RUBRIC_ID): string {
  const k = kappaReport(judge, set, rubric);
  const c3 = k.confusion[3]!.reduce((s, x) => s + x, 0);
  const j3 = k.confusion.reduce((s, r) => s + r[3]!, 0);
  const agree3 = k.confusion.reduce((s, r, i) => s + r.reduce((t, x, j) => t + ((i === 3) === (j === 3) ? x : 0), 0), 0) / k.pairs;
  return [
    `KAPPA judge=${judge} rubric=${rubric} set=${set || "tune"} pairs=${k.pairs} weighted=${k.weighted.toFixed(3)} cohen=${k.cohen.toFixed(3)} exact=${k.exact.toFixed(3)}`,
    "confusion (rows contrast 0-3, columns judge 0-3)",
    ...k.confusion.map(r => r.join(" ")),
    `grade-3 agreement=${agree3.toFixed(3)} contrast3=${c3} judge3=${j3}`,
  ].join("\n");
}
