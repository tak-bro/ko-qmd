import { describe, expect, test } from "vitest";
import { buildGoldset, clusterQueries, splitClusters } from "../scripts/real/goldset.js";
import { excerpt, gradeOf } from "../scripts/real/labels.js";
import type { GoldQuery, LogRow } from "../scripts/real/lib.js";
import type { RunFile } from "../scripts/real/run.js";
import { combine, duelKey, outcome, top1Changes, verdictOf } from "../scripts/real/duels.js";

const row = (query: string, extra: Partial<LogRow> = {}): LogRow => ({
  searches: [{ type: "lex", query }, { type: "vec", query }],
  collections: ["kb"], limit: 10, rerank: false, client: { role: "primary" }, ...extra,
});

describe("real-query goldset", () => {
  test("drops replay, probe and canary rows and keeps one query per distinct searches list", () => {
    const gold = buildGoldset([
      row("alpha deploy rollback"), row("alpha deploy rollback", { limit: 5 }),
      row("beta cache layer", { client: { role: "replay" } }),
      row("beta cache layer", { client: { role: "probe" } }),
      row("gamma login screen", { client: { role: "canary" } }),
    ]);
    expect(gold).toHaveLength(1);
    expect(gold[0]!.limit).toBe(5);
  });

  test("rerank true, timeout and an omitted value all land in group on", () => {
    const gold = buildGoldset([row("one thing", { rerank: true }), row("two things", { rerank: "timeout" }), row("three things", { rerank: null }), row("four things")]);
    expect(gold.map(q => q.group)).toEqual(["on", "on", "on", "off"]);
  });

  test("near-duplicate queries share a cluster, and the split never cuts a cluster", () => {
    const rows = Array.from({ length: 60 }, (_, i) => [row(`topic${i} service outage report`), row(`topic${i} service outage reports`)]).flat();
    const gold = buildGoldset(rows);
    const byCluster = new Map<number, Set<string>>();
    for (const q of gold) byCluster.set(q.cluster, (byCluster.get(q.cluster) ?? new Set()).add(q.split));
    for (const splits of byCluster.values()) expect(splits.size).toBe(1);
  });

  test("the split is a function of the clusters and the seed alone", () => {
    const clusters = Array.from({ length: 50 }, (_, i) => i % 37);
    expect(splitClusters(clusters)).toEqual(splitClusters(clusters));
    expect(splitClusters(clusters, 1)).not.toEqual(splitClusters(clusters, 2));
  });

  test("the dev share never overshoots its target", () => {
    const clusters = Array.from({ length: 101 }, (_, i) => i);
    const dev = splitClusters(clusters).filter(s => s === "dev").length;
    expect(dev).toBe(61);
  });

  test("unrelated queries stay in different clusters", () => {
    expect(new Set(clusterQueries([{ id: "a", text: "mobile push token refresh" }, { id: "b", text: "invoice export csv" }])).size).toBe(2);
  });
});

describe("judge excerpt", () => {
  test("strips frontmatter and shows the head plus the window that shares the most query words", () => {
    const body = "---\ntitle: x\n---\n" + "intro ".repeat(200) + "\nthe retry budget resets nightly\n" + "tail ".repeat(200);
    const text = excerpt(body, "retry budget");
    expect(text.startsWith("intro")).toBe(true);
    expect(text).toContain("retry budget resets nightly");
  });

  test("a short note is returned whole", () => {
    expect(excerpt("just a line", "anything")).toBe("just a line");
  });
});

describe("top-1 duels", () => {
  const q = (id: string, group: "off" | "on") => ({ id, group }) as GoldQuery;
  const run = (rows: Record<string, Partial<Record<"off" | "on", string[]>>>): RunFile => ({
    label: "t", commit: "c", env: {},
    rows: Object.fromEntries(Object.entries(rows).map(([id, l]) => [id, {
      lists: Object.fromEntries(Object.entries(l).map(([b, files]) => [b, files!.map(file => ({ file, score: 1 }))])), ms: {},
    }])),
  });

  test("only the same pick in both orders wins; anything else is a tie", () => {
    expect(combine("A", "B")).toBe("x");
    expect(combine("B", "A")).toBe("y");
    expect(combine("A", "A")).toBe("tie"); // first-position bias
    expect(combine("A", "tie")).toBe("tie");
    expect(combine("tie", "tie")).toBe("tie");
  });

  test("reads the answer list of the query's group and skips a query either run lacks", () => {
    const gold = [q("a", "off"), q("b", "on"), q("c", "off")];
    const before = run({ a: { off: ["x", "y"], on: ["z"] }, b: { off: ["x"], on: ["p"] }, c: { off: ["x"] } });
    const after = run({ a: { off: ["y", "x"], on: ["z"] }, b: { off: ["q"], on: ["p"] } });
    expect(top1Changes(gold, before, after).map(c => [c.q.id, c.before, c.after])).toEqual([["a", "x", "y"], ["b", "p", "p"]]);
  });

  test("outcome: +1 new wins, -1 old wins, 0 tie or unchanged, a note beats an empty list", () => {
    const c = (before?: string, after?: string) => ({ q: q("a", "off"), before, after });
    const pick = (w: string) => () => w;
    expect(outcome(c("x", "y"), pick("y"))).toBe(1);
    expect(outcome(c("x", "y"), pick("x"))).toBe(-1);
    expect(outcome(c("x", "y"), pick("tie"))).toBe(0);
    expect(outcome(c("x", "x"), () => { throw new Error("unchanged top-1 must not be judged"); })).toBe(0);
    expect(outcome(c(undefined, "y"), pick("tie"))).toBe(1);
    expect(outcome(c("x", undefined), pick("tie"))).toBe(-1);
  });

  test("a duel's key does not depend on the order it was asked in", () => {
    const x = { file: "qmd://a/x.md", hash: "1" }, y = { file: "qmd://a/y.md", hash: "2" };
    expect(duelKey("q1", x, y)).toBe(duelKey("q1", y, x));
    expect(duelKey("q1", x, y)).not.toBe(duelKey("q1", x, { ...y, hash: "3" }));
  });

  test("a reply without a valid winner has none", () => {
    expect(verdictOf({ winner: "B" })).toBe("B");
    expect(verdictOf({ winner: "C" })).toBeUndefined();
    expect(verdictOf(null)).toBeUndefined();
  });
});

describe("judge reply grade", () => {
  test("takes an integer grade 0-3", () => {
    expect(gradeOf({ grade: 0 })).toBe(0);
    expect(gradeOf({ grade: 3 })).toBe(3);
  });

  test("a reply without a valid grade has none", () => {
    expect(gradeOf({ grade: 4 })).toBeUndefined();
    expect(gradeOf({ grade: 1.5 })).toBeUndefined();
    expect(gradeOf({ grade: "2" })).toBeUndefined();
    expect(gradeOf({})).toBeUndefined();
    expect(gradeOf(null)).toBeUndefined();
  });
});
