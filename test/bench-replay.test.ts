/**
 * bench-replay.test.ts — the arithmetic behind the replay benchmark's verdict.
 *
 * The replay itself needs models and an index, so it is not run here. What is pinned is what turns
 * its rows into a claim: the percentile, and the gate that a row with a rerank timeout fails.
 */

import { describe, test, expect } from "vitest";
// @ts-expect-error -- plain ESM script without type declarations
import { quantile, gateVerdict, GATE_TARGETS } from "../scripts/bench-replay.mjs";

describe("quantile", () => {
  test("interpolates between order statistics", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([10, 20, 30, 40, 50], 0.9)).toBe(46);
  });

  test("does not depend on input order and leaves the input alone", () => {
    const values = [40, 10, 30, 20];
    expect(quantile(values, 0.5)).toBe(25);
    expect(values).toEqual([40, 10, 30, 20]);
  });

  test("is NaN for no rows, so an empty path never passes a target", () => {
    expect(quantile([], 0.5)).toBeNaN();
  });
});

describe("gateVerdict", () => {
  const within = { n: 6, p50: 250, p90: 900, timeouts: 0 };
  const offWithin = { n: 6, p50: 60, p90: 400, timeouts: 0 };

  test("passes when both paths meet their p50 and p90 targets", () => {
    expect(gateVerdict({ on: within, off: offWithin }).pass).toBe(true);
  });

  test("fails on a p90 miss even when p50 is met", () => {
    expect(gateVerdict({ on: { ...within, p90: GATE_TARGETS.on[1] + 1 }, off: offWithin }).pass).toBe(false);
  });

  test("fails on a rerank timeout even when the latency is met", () => {
    expect(gateVerdict({ on: { ...within, timeouts: 1 }, off: offWithin }).pass).toBe(false);
  });

  test("fails when a path has no rows", () => {
    expect(gateVerdict({ on: within, off: { n: 0, p50: NaN, p90: NaN, timeouts: 0 } }).pass).toBe(false);
    expect(gateVerdict({ on: within }).pass).toBe(false);
  });

  test("takes replacement targets, e.g. a measured reranker floor", () => {
    const slow = { ...within, p50: 500, p90: 1200 };
    expect(gateVerdict({ on: slow, off: offWithin }).pass).toBe(false);
    expect(gateVerdict({ on: slow, off: offWithin }, { on: [550, 1300], off: GATE_TARGETS.off }).pass).toBe(true);
  });
});
