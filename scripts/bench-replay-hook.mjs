/**
 * Preloaded into the replayed daemon (node --import) by bench-replay.mjs. The replay sends
 * `X-QMD-No-Log: 1`, so the query log has no row to read stage times from; this patches the loaded
 * query-log module to report each entry's stage milliseconds to QMD_REPLAY_STAGES (a JSONL file) first.
 * It writes numbers and the request's X-QMD-Qid only — never a query or a path. Nothing in the
 * shipped package loads this file.
 */
import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";

const out = process.env.QMD_REPLAY_STAGES;
if (out) {
  globalThis.__qmdReplayEntry = (entry) => {
    const header = (name) => entry.headers instanceof Headers ? entry.headers.get(name) : entry.headers[name];
    appendFileSync(out, JSON.stringify({
      qid: header("x-qmd-qid"),
      ms: entry.ms,
      stages: entry.stages ?? {},
      timeouts: entry.timeouts ?? [],
    }) + "\n");
  };
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!/\/dist\/query-log\.js$/.test(new URL(url).pathname)) return result;
      const source = result.source.toString();
      let wrapped;
      // dist/ is minified: export a wrapper instead of patching the function body.
      const patched = source.replace(/([\w$]+) as logQuery\b/, (_, id) => {
        wrapped = id;
        return "__qmdReplayLogQuery as logQuery";
      }) + `\nconst __qmdReplayLogQuery=(e,t)=>{globalThis.__qmdReplayEntry?.(e);return ${wrapped}(e,t)};\n`;
      if (!wrapped) throw new Error("bench-replay: logQuery not found in " + url);
      return { ...result, source: patched };
    },
  });
}
