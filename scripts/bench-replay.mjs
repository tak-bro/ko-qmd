#!/usr/bin/env node
/**
 * bench-replay — replay logged daemon queries against an isolated copy of the index, and report
 * latency per path (rerank on / off) and per stage.
 *
 *   node scripts/bench-replay.mjs prep
 *   node scripts/bench-replay.mjs build --label <name>
 *   node scripts/bench-replay.mjs run --label <name> [--root <package dir>] [--mode warm|cold|burst]
 *        [--path on|off|both] [--n <queries per path>] [--idle <seconds>] [--runs <n>] [--env K=V ...]
 *        [--vs <label,...>] [--env <label>:K=V ...]
 *   node scripts/bench-replay.mjs report --labels <a,b,...> [--mode warm]
 *   node scripts/bench-replay.mjs diff --base <label> --new <label> [--mode warm]
 *   node scripts/bench-replay.mjs gate --label <name> [--mode cold] [--on p50,p90] [--off p50,p90]
 *   node scripts/bench-replay.mjs floor --label <name> [--docs 1,8,40] [--tokens 8,64,128,256] [--iters 3] [--compare]
 *   node scripts/bench-replay.mjs clean
 *
 * Isolation. Everything lives in ~/.cache/qmd-bench-replay (0700; QMD_REPLAY_WORK overrides): a
 * `.backup` copy of the index with its llm_cache emptied, clones of the collections' notes with
 * their mtimes, a config that points at the clones, and the logged queries. The real index, the real
 * daemon and the real notes are only read. The daemon runs with INDEX_PATH, QMD_CONFIG_DIR and
 * XDG_CACHE_HOME set to the copy, on its own port, and every request carries X-QMD-No-Log: 1.
 * Results (file lists) and queries stay in that directory; report and diff print numbers and query
 * ordinals only.
 *
 * A run clones the index copy again, so every run starts from the same index and an empty rerank
 * cache. The queries of one run are sent once each, so no query is answered from the rerank cache.
 *
 * warm  queries back to back, after two throwaway queries that load the models.
 * cold  --idle seconds (default 600) with no request before every query. The paths alternate.
 * burst groups of 4 queries sent at the same time, as parallel tool calls do.
 */
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "..", "package.json"));
const WORK = process.env.QMD_REPLAY_WORK || join(homedir(), ".cache", "qmd-bench-replay");
const HOOK = join(here, "bench-replay-hook.mjs");
const STAGES = ["refresh", "load", "fts", "embed", "vec", "chunk", "rerank", "serialize"];

const args = process.argv.slice(2);
const command = args[0];
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const opts = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const quantile = (values, p) => {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  // Linear interpolation between order statistics (numpy default).
  const at = p * (s.length - 1);
  const lo = Math.floor(at);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (at - lo);
};
const median = (values) => quantile(values, 0.5);

function cloneTree(from, to) {
  // APFS clone keeps mtimes (-p); a plain copy elsewhere.
  if (process.platform === "darwin") execFileSync("cp", ["-cRp", from, to]);
  else cpSync(from, to, { recursive: true, preserveTimestamps: true });
}

async function prep() {
  if (existsSync(WORK)) rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true, mode: 0o700 });
  chmodSync(WORK, 0o700);
  const Database = require("better-sqlite3");
  const source = process.env.QMD_REPLAY_SOURCE_INDEX || join(homedir(), ".cache", "qmd", "index.sqlite");
  const src = new Database(source, { readonly: true });
  await src.backup(join(WORK, "index.base.sqlite"));
  src.close();

  const copy = new Database(join(WORK, "index.base.sqlite"));
  const cached = copy.prepare("SELECT COUNT(*) AS n FROM llm_cache").get().n;
  copy.exec("DELETE FROM llm_cache");
  copy.close();

  // Config: the real index.yml with every collection path swapped for a clone of its notes.
  const YAML = require("yaml");
  const configDir = process.env.QMD_CONFIG_DIR || join(homedir(), ".config", "qmd");
  const config = YAML.parse(readFileSync(join(configDir, "index.yml"), "utf8"));
  mkdirSync(join(WORK, "notes"));
  // A collection whose notes are not on this machine cannot be cloned: drop it from the copy's config.
  const absent = Object.keys(config.collections).filter((name) => !existsSync(config.collections[name].path));
  for (const name of absent) delete config.collections[name];
  for (const [name, collection] of Object.entries(config.collections)) {
    const to = join(WORK, "notes", name);
    cloneTree(collection.path, to);
    collection.path = to;
    delete collection.update;
  }
  mkdirSync(join(WORK, "config"));
  writeFileSync(join(WORK, "config", "index.yml"), YAML.stringify(config), { mode: 0o600 });

  mkdirSync(join(WORK, "xdg", "qmd"), { recursive: true });
  symlinkSync(join(homedir(), ".cache", "qmd", "models"), join(WORK, "xdg", "qmd", "models"));

  // QMD_REPLAY_LOG_DIR reads logs carried over from another machine without touching this one's.
  const logDir = process.env.QMD_REPLAY_LOG_DIR || join(homedir(), ".cache", "qmd");
  const rows = (process.env.QMD_REPLAY_LOGS || "2026-11,2026-12").split(",").flatMap((month) =>
    readFileSync(join(logDir, `queries-${month}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  // QMD_REPLAY_LIMIT_ROWS keeps the first N log rows, to replay the same set as an earlier baseline.
  const limitRows = Number(process.env.QMD_REPLAY_LIMIT_ROWS || rows.length);
  // /query rejects an unknown collection, and a log from another machine can name one this machine
  // lacks: keep the row and drop the names. The count is printed so a run states how many changed.
  const known = new Set(Object.keys(config.collections));
  let narrowed = 0;
  // "timeout" = rerank was on and missed its deadline; null left it to the daemon default, which is on.
  const queries = rows.slice(0, limitRows).map((r, i) => {
    const collections = r.collections?.filter((c) => known.has(c));
    if (collections && collections.length !== r.collections.length) narrowed++;
    return {
      id: i, path: r.rerank === false ? "off" : "on",
      searches: r.searches, collections, limit: r.limit, rerank: r.rerank !== false,
    };
  }).filter((q) => Array.isArray(q.searches) && q.searches.length > 0 && (!q.collections || q.collections.length > 0));
  writeFileSync(join(WORK, "queries.json"), JSON.stringify(queries), { mode: 0o600 });
  const n = (p) => queries.filter((q) => q.path === p).length;
  console.log(`prep: queries on=${n("on")} off=${n("off")} (log rows ${rows.length}, kept ${limitRows}); ` +
    `collections absent here=${absent.length}, rows narrowed to known collections=${narrowed}; ` +
    `llm_cache rows dropped from the copy=${cached}; work=${WORK}`);
}

/**
 * Freeze this checkout's dist/ under WORK/builds/<label>, so a later build does not change what an
 * earlier label measured. package-lock.json pins bin/qmd to the node runtime the daemon uses.
 */
function build() {
  const pkg = join(here, "..");
  const dir = join(WORK, "builds", opt("label"));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync(process.execPath, [join(pkg, "scripts", "build.mjs")], { cwd: pkg, stdio: "ignore" });
  for (const part of ["dist", "bin", "package.json"]) cloneTree(join(pkg, part), join(dir, part));
  writeFileSync(join(dir, "package-lock.json"), "{}");
  symlinkSync(realpathSync(join(pkg, "node_modules")), join(dir, "node_modules"));
  console.log(`build: ${dir}`);
}

async function startDaemon(root, port, stagesFile, extraEnv, dbPath) {
  const env = {
    ...process.env,
    INDEX_PATH: dbPath,
    QMD_CONFIG_DIR: join(WORK, "config"),
    XDG_CACHE_HOME: join(WORK, "xdg"),
    QMD_LLM_IDLE_TIMEOUT_MS: "0",
    QMD_REPLAY_STAGES: stagesFile,
    QMD_SOURCE_MODE: "0",
    NODE_OPTIONS: `--import=${HOOK}`,
    QMD_QUERY_LOG: "0",
    ...extraEnv,
  };
  delete env.CI;
  const taken = await fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false);
  if (taken) throw new Error(`port ${port} already answers — another daemon would be measured`);
  const child = spawn(process.execPath, [join(root, "bin", "qmd"), "mcp", "--http", "--host", "127.0.0.1", "--port", String(port)], {
    env, stdio: ["ignore", "ignore", "ignore"],
  });
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return child;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  child.kill();
  throw new Error("daemon did not answer /health");
}

async function send(port, query, qid) {
  const started = performance.now();
  const r = await fetch(`http://127.0.0.1:${port}/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-QMD-No-Log": "1", "X-QMD-Qid": qid, "X-QMD-Role": "replay" },
    body: JSON.stringify({ searches: query.searches, collections: query.collections ?? undefined, limit: query.limit, rerank: query.rerank }),
  });
  const body = await r.json();
  const ms = performance.now() - started;
  if (!r.ok) throw new Error(`query ${query.id}: HTTP ${r.status}`);
  return { ms, results: body.results.map((x) => [x.file, x.score]), timeouts: body.timeouts ?? [] };
}

const footprintMB = (pid) => {
  try {
    const text = execFileSync("footprint", ["-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const m = text.match(/phys_footprint:\s+([\d.]+)\s+(KB|MB|GB)/) ?? text.match(/Footprint:\s+([\d.]+)\s+(KB|MB|GB)/);
    return m ? Math.round(Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]]) : null;
  } catch {
    return null;
  }
};

async function run() {
  // --vs b,c replays the same queries against several builds at once, one daemon each on the
  // next ports, sending every query to each in turn (the first build rotates). Background load
  // then falls on all builds alike, so their difference holds even on a busy machine.
  const labels = [opt("label"), ...(opt("vs") ? opt("vs").split(",") : [])];
  const mode = opt("mode", "warm");
  const path = opt("path", "both");
  const idle = Number(opt("idle", 600));
  const runs = Number(opt("runs", 1));
  const n = opt("n") ? Number(opt("n")) : undefined;
  const port = Number(opt("port", 18181));
  // --env K=V sets every daemon's environment; --env <label>:K=V only that build's.
  const envOf = (label) => Object.fromEntries(opts("env").flatMap((kv) => {
    const scoped = kv.match(/^([\w.-]+):([A-Za-z_]\w*)=(.*)$/s);
    if (scoped) return scoped[1] === label ? [[scoped[2], scoped[3]]] : [];
    return [[kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]];
  }));
  const all = JSON.parse(readFileSync(join(WORK, "queries.json"), "utf8"));
  const builds = labels.map((label, k) => ({
    label,
    env: envOf(label),
    root: resolve(labels.length === 1 ? opt("root", join(WORK, "builds", label)) : join(WORK, "builds", label)),
    port: port + k,
    outDir: join(WORK, "runs", label),
  }));
  for (const b of builds) mkdirSync(b.outDir, { recursive: true });

  // Cold rows cost --idle seconds each: take every k-th query of the path so the sample covers it.
  const pick = (p) => {
    const qs = all.filter((q) => q.path === p);
    if (!n || n >= qs.length) return qs;
    return Array.from({ length: n }, (_, i) => qs[Math.floor(((i + 0.5) * qs.length) / n)]);
  };
  for (let r = 0; r < runs; r++) {
    const on = path === "off" ? [] : pick("on");
    const off = path === "on" ? [] : pick("off");
    // Interleave so both paths see the same machine state over the run.
    const order = [];
    for (let i = 0; i < Math.max(on.length, off.length); i++) {
      if (on[i]) order.push(on[i]);
      if (off[i]) order.push(off[i]);
    }
    for (const b of builds) {
      b.runId = readdirSync(b.outDir).filter((f) => f.startsWith(`${mode}-`) && f.endsWith(".json")).length;
      b.db = join(WORK, `index.${b.port}.sqlite`);
      for (const suffix of ["", "-wal", "-shm"]) rmSync(b.db + suffix, { force: true });
      cpSync(join(WORK, "index.base.sqlite"), b.db);
      b.stagesFile = join(WORK, `stages.${b.port}.jsonl`);
      rmSync(b.stagesFile, { force: true });
      b.rows = [];
    }
    try {
      for (const b of builds) b.daemon = await startDaemon(b.root, b.port, b.stagesFile, b.env, b.db);
      // Throwaway queries load the models: a cold *load* is not what either mode measures.
      const warmup = all.find((q) => q.path === "on" && q.searches.length >= 2) ?? all[0];
      for (const b of builds) {
        await send(b.port, { ...warmup, limit: 1, searches: warmup.searches.map((s) => ({ ...s, query: "warm up" })) }, "warmup-1");
        await send(b.port, { ...warmup, limit: 1, searches: warmup.searches.map((s) => ({ ...s, query: "warm up again" })) }, "warmup-2");
      }
      const record = (b, q, res, extra = {}) => b.rows.push({ id: q.id, path: q.path, ms: res.ms, timeouts: res.timeouts, results: res.results, ...extra });
      const turn = (i) => builds.map((_, k) => builds[(i + k) % builds.length]);
      if (mode === "burst") {
        for (let i = 0; i < order.length; i += 4) {
          const group = order.slice(i, i + 4);
          for (const b of turn(i / 4)) {
            const answers = await Promise.all(group.map((q) => send(b.port, q, String(q.id))));
            group.forEach((q, k) => record(b, q, answers[k]));
          }
        }
      } else {
        for (const [i, q] of order.entries()) {
          if (mode === "cold") await sleep(idle * 1000);
          for (const b of turn(i)) record(b, q, await send(b.port, q, String(q.id)), mode === "cold" ? { idle } : {});
        }
      }
    } finally {
      for (const b of builds) {
        if (!b.daemon) continue;
        b.footprintMB = footprintMB(b.daemon.pid);
        b.daemon.kill();
        await new Promise((res) => { b.daemon.on("exit", res); setTimeout(res, 5000); });
      }
    }
    for (const b of builds) {
      const stageRows = new Map(readFileSync(b.stagesFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((s) => [s.qid, s]));
      for (const row of b.rows) row.stages = stageRows.get(String(row.id))?.stages ?? null;
      const meta = { label: b.label, root: b.root, mode, runId: b.runId, at: new Date().toISOString(), env: b.env,
        footprintMB: b.footprintMB, idle: mode === "cold" ? idle : undefined, paired: labels.length > 1 ? labels : undefined };
      writeFileSync(join(b.outDir, `${mode}-${b.runId}.json`), JSON.stringify({ meta, rows: b.rows }), { mode: 0o600 });
      summary(b.label, mode, [{ meta, rows: b.rows }]);
    }
  }
}

const loadRuns = (label, mode) => {
  const dir = join(WORK, "runs", label);
  return readdirSync(dir).filter((f) => f.startsWith(`${mode}-`) && f.endsWith(".json")).sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
};

/** p50 / p90 per run, then the median across runs. */
function stats(runs, path) {
  const perRun = runs.map(({ rows }) => rows.filter((r) => r.path === path));
  const at = (p) => median(perRun.map((rows) => quantile(rows.map((r) => r.ms), p)));
  const stage = {};
  for (const s of STAGES) {
    const values = perRun.map((rows) => rows.map((r) => r.stages?.[s]).filter((v) => v !== undefined));
    if (values.some((v) => v.length)) stage[s] = [median(values.map((v) => quantile(v, 0.5))), median(values.map((v) => quantile(v, 0.9)))];
  }
  return { n: perRun[0].length, p50: at(0.5), p90: at(0.9), stage, timeouts: perRun.flat().filter((r) => r.timeouts.length).length };
}

function summary(label, mode, runs) {
  const fmt = (x) => (Number.isFinite(x) ? x.toFixed(0) : "-");
  console.log(`\n${label} ${mode} runs=${runs.length} footprintMB=${runs.map((r) => r.meta.footprintMB).join("/")}`);
  for (const p of ["on", "off"]) {
    const s = stats(runs, p);
    if (!s.n) continue;
    console.log(`  rerank ${p.padEnd(3)} n=${s.n} p50=${fmt(s.p50)} p90=${fmt(s.p90)} timeouts=${s.timeouts} | ` +
      Object.entries(s.stage).map(([k, [a, b]]) => `${k} ${fmt(a)}/${fmt(b)}`).join("  "));
  }
}

/**
 * Targets per path as [p50, p90] ms. A row whose answer carried timeouts fails the gate on its own:
 * an answer in RRF order is not a fast rerank.
 */
export const GATE_TARGETS = { on: [300, 950], off: [66, 430] };

export function gateVerdict(perPath, targets = GATE_TARGETS) {
  const lines = [];
  let pass = true;
  for (const [path, [p50, p90]] of Object.entries(targets)) {
    const s = perPath[path];
    if (!s || !s.n) { pass = false; lines.push(`rerank ${path}: no rows`); continue; }
    const ok = s.p50 <= p50 && s.p90 <= p90 && s.timeouts === 0;
    if (!ok) pass = false;
    lines.push(`rerank ${path}: p50 ${s.p50.toFixed(0)}/${p50} p90 ${s.p90.toFixed(0)}/${p90} timeouts ${s.timeouts} ${ok ? "ok" : "MISS"}`);
  }
  return { pass, lines };
}

function gate() {
  const runs = loadRuns(opt("label"), opt("mode", "cold"));
  const pair = (v, fallback) => (v ? v.split(",").map(Number) : fallback);
  // --on / --off "p50,p90" replace a target, e.g. the measured reranker floor plus a tenth of the rest.
  const targets = { on: pair(opt("on"), GATE_TARGETS.on), off: pair(opt("off"), GATE_TARGETS.off) };
  const { pass, lines } = gateVerdict({ on: stats(runs, "on"), off: stats(runs, "off") }, targets);
  console.log(`gate ${opt("label")} ${opt("mode", "cold")} runs=${runs.length}`);
  for (const line of lines) console.log(`  ${line}`);
  console.log(pass ? "GATE PASS" : "GATE FAIL");
  if (!pass) process.exitCode = 1;
}

/**
 * Pure reranker inference time of a build on this machine: LlamaCpp.rerank, the call the daemon
 * makes, over synthetic documents of a fixed token length (no note text). Per (documents × tokens)
 * the median of --iters calls after one warm-up call. The fit ms/doc = a + b × tokens splits the
 * fixed per-document cost (template and query re-evaluated for each document) from the length cost.
 * Lengths are counted with LlamaCpp.tokenize (the embedding model's Qwen3 vocabulary).
 */
async function floor() {
  const root = resolve(opt("root", join(WORK, "builds", opt("label"))));
  const counts = opt("docs", "1,8,40").split(",").map(Number);
  const lengths = opt("tokens", "8,64,128,256").split(",").map(Number);
  const iters = Number(opt("iters", 3));
  Object.assign(process.env, { XDG_CACHE_HOME: join(WORK, "xdg"), QMD_CONFIG_DIR: join(WORK, "config"), QMD_LLM_IDLE_TIMEOUT_MS: "0" });
  // The daemon's launcher sets this before the native binding loads; so must this process.
  if (process.platform === "darwin" && process.env.QMD_METAL_KEEP_RESIDENCY !== "1") process.env.GGML_METAL_NO_RESIDENCY ||= "1";
  const { getDefaultLlamaCpp } = await import(join(root, "dist", "llm.js"));
  const llm = getDefaultLlamaCpp();
  const query = "데몬 검색 지연을 줄이는 리랭커 설정과 측정 방법 reranker latency measurement";
  const filler = Array.from({ length: 400 }, (_, i) =>
    `항목 ${i}: 색인 갱신과 임베딩 캐시는 질의 지연에 영향을 준다. Section ${i} notes how the index refresh and the embedding cache affect query latency.`).join(" ");
  const tokens = await llm.tokenize(filler);
  // Each document starts at its own offset, so no two texts are equal and none is deduplicated.
  const docs = async (count, length, from) => Promise.all(Array.from({ length: count }, async (_, i) =>
    ({ file: `d${i}`, text: await llm.detokenize(tokens.slice((from + i) * 7, (from + i) * 7 + length)) })));
  // --compare scores every batch twice, with rankAll (QMD_RERANK_PREFIX_REUSE=0) and with the
  // build's default, and reports both times and the largest score difference.
  const compare = args.includes("--compare");
  const timed = async (batch, reuse) => {
    if (reuse === undefined) delete process.env.QMD_RERANK_PREFIX_REUSE;
    else process.env.QMD_RERANK_PREFIX_REUSE = reuse;
    const started = performance.now();
    const { results } = await llm.rerank(query, batch);
    return { ms: performance.now() - started, scores: results.slice().sort((x, y) => x.index - y.index).map((r) => r.score) };
  };
  await llm.rerank(query, await docs(1, 64, 0));
  const rows = [];
  let from = 1;
  for (const length of lengths) {
    for (const count of counts) {
      const times = [], baseTimes = [];
      let delta = 0;
      for (let k = 0; k < iters; k++) {
        const batch = await docs(count, length, from);
        from += count;
        const base = compare ? await timed(batch, "0") : null;
        const own = await timed(batch, compare ? undefined : process.env.QMD_RERANK_PREFIX_REUSE);
        times.push(own.ms);
        if (base) {
          baseTimes.push(base.ms);
          delta = Math.max(delta, ...own.scores.map((s, i) => Math.abs(s - base.scores[i])));
        }
      }
      const ms = median(times);
      const row = { count, length, ms, ...(compare ? { rankAllMs: median(baseTimes), maxScoreDelta: delta } : {}) };
      rows.push(row);
      console.log(`floor docs=${String(count).padStart(2)} tokens=${String(length).padStart(3)} ms=${ms.toFixed(0).padStart(5)} ms/doc=${(ms / count).toFixed(1)}` +
        (compare ? ` | rankAll ms=${row.rankAllMs.toFixed(0)} max|Δscore|=${delta.toExponential(2)}` : ""));
    }
  }
  // Least squares of ms/doc against tokens, over the largest document count.
  const most = Math.max(...counts);
  const points = rows.filter((r) => r.count === most).map((r) => [r.length, r.ms / r.count]);
  const mx = points.reduce((s, [x]) => s + x, 0) / points.length;
  const my = points.reduce((s, [, y]) => s + y, 0) / points.length;
  const b = points.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / points.reduce((s, [x]) => s + (x - mx) ** 2, 0);
  console.log(`fit docs=${most}: ms/doc = ${(my - b * mx).toFixed(1)} + ${b.toFixed(3)} × tokens`);
  writeFileSync(join(WORK, `floor-${opt("label")}.json`), JSON.stringify({ at: new Date().toISOString(), rows, a: my - b * mx, b }), { mode: 0o600 });
  await llm.dispose();
}

function diff() {
  const base = loadRuns(opt("base"), opt("mode", "warm"))[0];
  const next = loadRuns(opt("new"), opt("mode", "warm"))[0];
  const byId = new Map(base.rows.map((r) => [r.id, r]));
  let same10 = 0, top1 = 0, n = 0;
  const changed = [];
  for (const row of next.rows) {
    const before = byId.get(row.id);
    if (!before) continue;
    n++;
    const a = before.results.slice(0, 10).map((x) => x[0]);
    const b = row.results.slice(0, 10).map((x) => x[0]);
    if (a.length === b.length && a.every((f, i) => f === b[i])) same10++;
    else changed.push(`${row.path}#${row.id}${a[0] === b[0] ? "" : " TOP1"}`);
    if (a[0] === b[0]) top1++;
  }
  console.log(`diff ${opt("base")} -> ${opt("new")}: n=${n} top10-identical=${same10} top1-identical=${top1}`);
  if (changed.length) console.log(`changed: ${changed.join(", ")}`);
}

// Imported by test/bench-replay.test.ts for quantile and gateVerdict: run the CLI only as a script.
const isMain = (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (!isMain) { /* imported */ }
else if (command === "prep") await prep();
else if (command === "build") build();
else if (command === "run") await run();
else if (command === "report") {
  const mode = opt("mode", "warm");
  for (const label of opt("labels").split(",")) summary(label, mode, loadRuns(label, mode));
} else if (command === "diff") diff();
else if (command === "gate") gate();
else if (command === "floor") await floor();
else if (command === "clean") rmSync(WORK, { recursive: true, force: true });
else {
  console.error("usage: bench-replay.mjs prep|build|run|report|diff|gate|floor|clean");
  process.exit(2);
}
