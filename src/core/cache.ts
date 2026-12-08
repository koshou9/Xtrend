import type { Relation, GraphPage } from "./types";
import { cleanGraph } from "./wire";
export interface StoragePort {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}
export interface CacheEntry {
  account: string;
  tweetId: string;
  kind: "repost" | "quote";
  page: GraphPage;
  touchedAt: number;
}
const KEY = "graph-cache:v1";
const TTL = 7 * 24 * 60 * 60_000;
export const GRAPH_BUDGET = 5 * 1024 * 1024;
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;
function trimToBudget(entries: CacheEntry[]): CacheEntry[] {
  const sizes = entries.map(bytes);
  let total = 2;
  let keepFrom = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const added = sizes[i]! + (keepFrom < entries.length ? 1 : 0);
    if (total + added > GRAPH_BUDGET) break;
    total += added;
    keepFrom = i;
  }
  return keepFrom === 0 ? entries : entries.slice(keepFrom);
}
export function relationKey(r: Relation): string {
  return r.kind === "repost" ? `r:${r.author.id}` : `q:${r.tweet.id}`;
}
export function mergeRelations(a: Relation[], b: Relation[]): Relation[] {
  return [...new Map([...a, ...b].map((r) => [relationKey(r), r])).values()];
}
export class GraphCache {
  private static queues = new WeakMap<StoragePort, Promise<unknown>>();
  constructor(
    private storage: StoragePort,
    private now = () => Date.now(),
  ) {}
  private transact<T>(fn: () => Promise<T>): Promise<T> {
    const result = (
      GraphCache.queues.get(this.storage) ?? Promise.resolve()
    ).then(fn);
    GraphCache.queues.set(
      this.storage,
      result.then(
        () => {},
        () => {},
      ),
    );
    return result;
  }
  private async entries(): Promise<{ entries: CacheEntry[]; pruned: boolean }> {
    const data = await this.storage.get(KEY);
    if (!Array.isArray(data))
      return { entries: [], pruned: data !== undefined };
    const now = this.now();
    let entries = data.flatMap((v) => {
      if (
        !v ||
        typeof v.account !== "string" ||
        !/^\d+$/.test(v.tweetId) ||
        !["repost", "quote"].includes(v.kind) ||
        !Number.isFinite(v.touchedAt)
      )
        return [];
      const page = cleanGraph(v.page);
      return page && now - page.observedAt < TTL && page.observedAt <= now
        ? [
            {
              account: v.account,
              tweetId: v.tweetId,
              kind: v.kind,
              touchedAt: v.touchedAt,
              page,
            },
          ]
        : [];
    });
    let pruned = entries.length !== data.length;
    entries.sort((a, b) => a.touchedAt - b.touchedAt);
    if (entries.length > 1000) {
      entries = entries.slice(-1000);
      pruned = true;
    }
    return { entries, pruned };
  }
  get(account: string, tweetId: string, kind: "repost" | "quote") {
    return this.transact(async () => {
      if (!account || account === "anonymous") return null;
      const { entries, pruned } = await this.entries(),
        entry = entries.find(
          (e) =>
            e.account === account && e.tweetId === tweetId && e.kind === kind,
        );
      if (entry) entry.touchedAt = this.now();
      if (entry || pruned) await this.storage.set(KEY, entries);
      return entry?.page ?? null;
    });
  }
  put(
    account: string,
    tweetId: string,
    kind: "repost" | "quote",
    page: GraphPage,
  ) {
    return this.transact(async () => {
      if (!account || account === "anonymous") return;
      let entries = (await this.entries()).entries.filter(
        (e) =>
          !(e.account === account && e.tweetId === tweetId && e.kind === kind),
      );
      entries.push({ account, tweetId, kind, page, touchedAt: this.now() });
      entries.sort((a, b) => a.touchedAt - b.touchedAt);
      if (entries.length > 1000) entries = entries.slice(-1000);
      entries = trimToBudget(entries);
      await this.storage.set(KEY, entries);
    });
  }
  clear() {
    return this.transact(() => this.storage.remove(KEY));
  }
  prune() {
    return this.transact(async () => {
      let entries = (await this.entries()).entries;
      entries.sort((a, b) => a.touchedAt - b.touchedAt);
      if (entries.length > 1000) entries = entries.slice(-1000);
      entries = trimToBudget(entries);
      if (
        JSON.stringify(await this.storage.get(KEY)) !== JSON.stringify(entries)
      )
        await this.storage.set(KEY, entries);
    });
  }
}
