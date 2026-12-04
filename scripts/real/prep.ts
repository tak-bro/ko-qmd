/**
 * prep.ts — isolated copy of the user's index for the real-query evaluation.
 *
 *   tsx scripts/real/prep.ts
 *
 * Reads ~/.cache/qmd/index.sqlite (QMD_REAL_SOURCE overrides) through SQLite's backup API, read-only,
 * and writes REAL_DIR/index.sqlite. The copy's llm_cache is emptied so no score comes from the
 * user's cache. No update or embed touches the source, and the copy is never refreshed from disk.
 */

import { existsSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { REAL_DIR, realPath } from "./lib.js";

interface Db {
  backup(path: string): Promise<unknown>;
  exec(sql: string): void;
  prepare(sql: string): { get(): { n: number } };
  close(): void;
}
const Database = createRequire(import.meta.url)("better-sqlite3") as new (path: string, opts?: { readonly?: boolean }) => Db;

const source = process.env.QMD_REAL_SOURCE || join(homedir(), ".cache", "qmd", "index.sqlite");
mkdirSync(REAL_DIR, { recursive: true, mode: 0o700 });
const target = realPath("index.sqlite");
for (const f of [target, target + "-wal", target + "-shm"]) if (existsSync(f)) rmSync(f);
const src = new Database(source, { readonly: true });
await src.backup(target);
src.close();
const copy = new Database(target);
copy.exec("DELETE FROM llm_cache");
const docs = copy.prepare("SELECT COUNT(*) AS n FROM documents WHERE active = 1").get().n;
const chunks = copy.prepare("SELECT COUNT(*) AS n FROM content_vectors").get().n;
copy.close();
chmodSync(target, 0o600);
console.log(`prep docs=${docs} chunks=${chunks} -> ${target}`);
