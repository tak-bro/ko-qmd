import { describe, expect, test } from "vitest";
import { buildGoldset, clusterQueries, splitClusters } from "../scripts/real/goldset.js";
import { excerpt, gradeOf } from "../scripts/real/labels.js";
import type { LogRow } from "../scripts/real/lib.js";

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
