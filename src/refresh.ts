/**
 * refresh.ts - keep the text index current for the daemon, without `qmd update`.
 *
 * A note written a minute ago should be findable now. The index only moves when someone runs
 * `qmd update`, and nobody does between writing and asking, so the daemon checks the
 * collections a query is about to search and re-indexes the ones that changed on disk.
 *
 * Three things it deliberately does not do:
 * - Run a collection's `update:` command. That is a shell hook (`git pull` in the documented
 *   example), gated on `qmd trust` for project-local configs; firing it because a query
 *   arrived would run commands nobody asked for.
 * - Clear the LLM cache. `store.update()` does, and a refresh after every edit would then send
 *   every following query through expansion and rerank cold.
 * - Embed. Embedding 232 documents takes minutes on a laptop GPU; a new note is findable by
 *   BM25 immediately and by vector search after the next `qmd embed`.
 */

import { statSync, watch as fsWatch } from "node:fs";
import { resolve } from "node:path";
import type { QMDStore } from "./index.js";
import {
  getStoreCollections,
  listCollectionFiles,
  listCollections,
  reindexCollection,
} from "./store.js";
import { isCollectionPathInsideProject, isLocalConfigPath } from "./trust.js";

export type RefreshCollection = {
  readonly name: string;
  readonly path: string;
  readonly pattern: string;
  readonly ignore?: string[];
};

export type CollectionSnapshot = {
  readonly fileCount: number;
  readonly newestMtimeMs: number;
};

export type IndexRefresherDeps = {
  /** Collections with the time the index last recorded a change in each, or null if never. */
  readonly listCollections: () => ReadonlyArray<RefreshCollection & { readonly lastIndexedMs: number | null }>;
  readonly snapshot: (collection: RefreshCollection) => Promise<CollectionSnapshot>;
  readonly reindex: (collection: RefreshCollection) => Promise<void>;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly onError?: (collection: string, error: unknown) => void;
  /**
   * Watch a collection's directory. `onChange` gets the changed path relative to the
   * collection root (null when the platform does not say); `onFail` means the watcher stopped
   * and events may have been lost. Returns null when the directory cannot be watched — the
   * collection then keeps the cooldown walk.
   */
  readonly watch?: (
    collection: RefreshCollection,
    onChange: (relativePath: string | null) => void,
    onFail: () => void,
  ) => { close: () => void } | null;
};

export type IndexRefresher = {
  /** Re-index each named collection that changed on disk. Never rejects. */
  readonly refreshIfStale: (collections: readonly string[]) => Promise<void>;
  /** Re-check now, ignoring the cooldown — for a caller that just wrote into the collection. */
  readonly refreshNow: (collections: readonly string[]) => Promise<void>;
  /** Stop every watcher and wait for walks in flight. Later queries fall back to the cooldown walk. */
  readonly close: () => Promise<void>;
};

/** How long a collection's last check stays good. Bounds the directory walk, not the re-index. */
export const REFRESH_COOLDOWN_MS = 30_000;

/**
 * A watched collection with no event is not walked before a query. Events can still be lost
 * (a watcher dropping a burst, a volume remounted), so it is walked anyway this often — in the
 * background, never inside a query.
 */
export const WATCHED_SAFETY_WALK_FACTOR = 20;

/** Directories listCollectionFiles never indexes; events under them change nothing. */
const EXCLUDED_DIRS = new Set(["node_modules", ".git", ".cache", "vendor", "dist", "build"]);

/**
 * Whether an event at `relativePath` can change what the collection indexes. Mirrors the fixed
 * rules of listCollectionFiles: hidden segments and the excluded directories never count.
 * A collection's own `ignore` patterns are deliberately not applied — fast-glob (indexing) and
 * a matcher here disagree on negations and brace ranges, and a wrongly dropped event hides an
 * edit, while a spare walk only costs one walk. A bare folder name counts: that is all a
 * platform reports when a folder of notes is moved in.
 */
const eventCounts = (relativePath: string | null): boolean => {
  if (relativePath === null || relativePath === "") return true;
  const parts = relativePath.split("\\").join("/").split("/");
  return !parts.some(part => part.startsWith(".") || EXCLUDED_DIRS.has(part));
};

type CollectionState = {
  checkedAt: number;
  /** The watch sequence number when the last completed walk started (see WatchState). */
  walkedSeq: number;
  /** When this refresher last re-indexed the collection — see the touched-file note below. */
  refreshedAt: number;
  fileCount: number;
};

export const createIndexRefresher = (deps: IndexRefresherDeps): IndexRefresher => {
  const now = deps.now ?? Date.now;
  const cooldownMs = deps.cooldownMs ?? REFRESH_COOLDOWN_MS;
  const state = new Map<string, CollectionState>();
  // One refresh per collection at a time: two queries arriving together would otherwise both
  // see the same stale collection and index it twice, the second waiting on the first's lock.
  const inflight = new Map<string, Promise<void>>();
  // Set by refreshNow, consumed by the first pass that starts afterwards — that pass walks
  // the directory no matter the cooldown, and a pass that started earlier leaves it set.
  const forced = new Set<string>();
  // Per watched collection: seq counts the events that could change the index. A walk records
  // the seq it started at, so "nothing since the last walk" is walkedSeq === seq, and a query
  // never settles for a walk that started before the last event it could have missed.
  // key: path, pattern and ignore — a collection repointed or re-scoped needs a fresh walk.
  type WatchState = { key: string; seq: number; handle: { close: () => void } | null; failed: boolean };
  const watchKey = (c: RefreshCollection): string => JSON.stringify([c.path, c.pattern, c.ignore ?? []]);
  const watches = new Map<string, WatchState>();
  const inflightSeq = new Map<string, number>();
  // One counter for every watcher, so a replaced watcher's numbers never repeat an older one's:
  // a pass started under the old watcher can never pass for one started after the change.
  let epoch = 0;
  let closed = false;

  const watchStateFor = (collection: RefreshCollection): WatchState | undefined => {
    if (!deps.watch || closed) return undefined;
    let w = watches.get(collection.name);
    const key = watchKey(collection);
    if (w && w.key === key) return w.failed ? undefined : w;
    if (w) {
      // The collection now points elsewhere or indexes other files: walk it again. The state
      // is kept, so a narrowed scope still shows up as a changed file count and re-indexes.
      w.handle?.close();
      forced.add(collection.name);
    }
    const state_: WatchState = { key, seq: ++epoch, handle: null, failed: false };
    watches.set(collection.name, state_);
    const fail = () => {
      if (state_.failed) return;
      state_.failed = true;
      state_.handle?.close();
      // An event may have been lost with the watcher: walk on the next query.
      forced.add(collection.name);
    };
    try {
      state_.handle = deps.watch(
        collection,
        (relativePath) => { if (eventCounts(relativePath)) state_.seq = ++epoch; },
        fail,
      );
    } catch {
      state_.handle = null;
    }
    if (!state_.handle) {
      state_.failed = true;
      return undefined;
    }
    w = state_;
    return w;
  };

  const refreshOne = async (collection: RefreshCollection & { lastIndexedMs: number | null }): Promise<void> => {
    const startedAt = now();
    const previous = state.get(collection.name);
    const force = forced.delete(collection.name);
    const watched = watchStateFor(collection);
    const startSeq = watched?.seq ?? 0;
    inflightSeq.set(collection.name, startSeq);
    if (!force && !watched && previous && startedAt - previous.checkedAt < cooldownMs) return;

    const snap = await deps.snapshot(collection);
    // reindexCollection deactivates every document it does not see, and an unmounted drive or
    // a dropped network share looks exactly like "every file was deleted". Emptying a
    // collection is a choice for someone running `qmd update` by hand, not for a query.
    const vanished = snap.fileCount === 0 && (previous?.fileCount ?? 0) > 0;
    if (vanished) {
      state.set(collection.name, { ...previous!, checkedAt: startedAt, walkedSeq: startSeq });
      return;
    }
    // reindexCollection only records a change when content changes, so a file whose mtime
    // moved and whose content did not stays "newer than the index" for good. Measuring
    // against this refresher's own last pass as well stops that file re-indexing the
    // collection on every cooldown.
    const indexedAt = Math.max(collection.lastIndexedMs ?? 0, previous?.refreshedAt ?? 0);
    const somethingIsNewer = snap.newestMtimeMs > indexedAt;
    const fileSetChanged = previous !== undefined && snap.fileCount !== previous.fileCount;

    if (!somethingIsNewer && !fileSetChanged) {
      state.set(collection.name, {
        checkedAt: startedAt,
        walkedSeq: startSeq,
        refreshedAt: previous?.refreshedAt ?? 0,
        fileCount: snap.fileCount,
      });
      return;
    }

    await deps.reindex(collection);
    state.set(collection.name, { checkedAt: startedAt, walkedSeq: startSeq, refreshedAt: startedAt, fileCount: snap.fileCount });
  };

  const startPass = (collection: RefreshCollection & { lastIndexedMs: number | null }): Promise<void> => {
    const started = refreshOne(collection)
      .catch((error: unknown) => { deps.onError?.(collection.name, error); })
      .finally(() => { inflight.delete(collection.name); inflightSeq.delete(collection.name); });
    inflight.set(collection.name, started);
    return started;
  };

  const refreshShared = (collection: RefreshCollection & { lastIndexedMs: number | null }): Promise<void> => {
    const watched = watchStateFor(collection);
    const running = inflight.get(collection.name);
    if (!watched) return running ?? startPass(collection);

    const arrivalSeq = watched.seq;
    const previous = state.get(collection.name);
    const clean = previous !== undefined && previous.walkedSeq === arrivalSeq && !forced.has(collection.name);
    if (clean) {
      // Nothing that could change the index happened since the last walk: answer now, and
      // let a long-unchecked collection catch lost events in the background.
      if (!running && now() - previous.checkedAt >= cooldownMs * WATCHED_SAFETY_WALK_FACTOR) {
        void startPass(collection);
      }
      return Promise.resolve();
    }
    if (!running) return startPass(collection);
    // A pass that started before the last event may already have walked past the changed file.
    const runningSeq = inflightSeq.get(collection.name) ?? -1;
    if (runningSeq >= arrivalSeq) return running;
    // Look the collection up again: its config may have changed while that pass ran.
    return running.then(() => refreshIfStale([collection.name]));
  };

  const refreshIfStale = async (names: readonly string[]): Promise<void> => {
    // The lookup reads the index, and SQLITE_BUSY from the other writer — the launchd job
    // running `qmd update` — is exactly the failure this refresh has to survive. Letting it
    // out here would fail the query the refresh was meant to help.
    let targets: ReturnType<IndexRefresherDeps["listCollections"]>;
    try {
      const wanted = new Set(names);
      targets = deps.listCollections().filter(c => wanted.has(c.name));
    } catch (error) {
      for (const name of names) deps.onError?.(name, error);
      return;
    }
    await Promise.all(targets.map(refreshShared));
  };

  return {
    refreshIfStale,
    close: async () => {
      closed = true;
      for (const w of watches.values()) w.handle?.close();
      watches.clear();
      // A background safety walk may still be re-indexing; the caller closes the store next.
      await Promise.all([...inflight.values()]);
    },
    refreshNow: async (names) => {
      for (const name of names) forced.add(name);
      // A pass already in flight may have walked before the write landed; joining a pass
      // that starts after the flag is fine — it consumed the flag and walks fresh.
      await Promise.all(names.map(name => inflight.get(name)));
      await refreshIfStale(names);
    },
  };
};

const snapshotCollection = async (collection: RefreshCollection): Promise<CollectionSnapshot> => {
  const files = await listCollectionFiles(collection.path, collection.pattern, collection.ignore);
  let newestMtimeMs = 0;
  for (const file of files) {
    try {
      newestMtimeMs = Math.max(newestMtimeMs, statSync(resolve(collection.path, file)).mtimeMs);
    } catch {
      // Deleted between the glob and the stat — the count already reflects the listing.
    }
  }
  return { fileCount: files.length, newestMtimeMs };
};

/**
 * A refresher wired to a store's own collections.
 *
 * `configPath`, when given, is the config the daemon was started from. A project-local config
 * arrives with `git clone`, so its collection paths outside the project are somebody else's
 * choice until the user runs `qmd trust`; `qmd update` skips them for an untrusted config, and
 * a refresh — which never asks — skips them always.
 */
export const createStoreIndexRefresher = (
  store: QMDStore,
  options: {
    configPath?: string;
    cooldownMs?: number;
    onError?: (collection: string, error: unknown) => void;
    /** Watch collection directories so an unchanged collection is never walked before a query (default: on; QMD_REFRESH_WATCH=0 turns it off). */
    watch?: boolean;
  } = {},
): IndexRefresher => {
  const db = store.internal.db;
  const configPath = options.configPath;
  const isOutsideLocalProject = (path: string): boolean =>
    configPath !== undefined && isLocalConfigPath(configPath) && !isCollectionPathInsideProject(configPath, path);

  return createIndexRefresher({
    listCollections: () => {
      const lastIndexed = new Map(listCollections(db).map(c => [c.name, c.last_modified]));
      return getStoreCollections(db)
        .filter(c => !isOutsideLocalProject(c.path))
        .map(c => {
          const stamp = lastIndexed.get(c.name);
          return {
            name: c.name,
            path: c.path,
            pattern: c.pattern || "**/*.md",
            ignore: c.ignore,
            lastIndexedMs: stamp ? Date.parse(stamp) : null,
          };
        });
    },
    snapshot: snapshotCollection,
    reindex: async (c) => {
      await reindexCollection(store.internal, c.path, c.pattern, c.name, { ignorePatterns: c.ignore });
    },
    cooldownMs: options.cooldownMs,
    onError: options.onError,
    watch: (options.watch ?? process.env.QMD_REFRESH_WATCH !== "0") ? watchCollectionDir : undefined,
  });
};

/** fs.watch over the whole tree (FSEvents on macOS, inotify per directory on Linux). */
const watchCollectionDir = (
  collection: RefreshCollection,
  onChange: (relativePath: string | null) => void,
  onFail: () => void,
): { close: () => void } | null => {
  try {
    const watcher = fsWatch(collection.path, { recursive: true, persistent: false }, (_event, filename) => {
      onChange(filename === null || filename === undefined ? null : String(filename));
    });
    watcher.on("error", onFail);
    return { close: () => watcher.close() };
  } catch {
    return null;
  }
};