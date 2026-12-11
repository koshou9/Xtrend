import { browser } from "wxt/browser";
import {
  nativeTabMessage,
  cleanupNativeTabs,
} from "../src/platform/native-tabs";
import {
  MonitorEngine,
  postBark,
  validateBark,
  barkServer,
} from "../src/core/monitor";
import { GraphCache, type StoragePort } from "../src/core/cache";
import { cleanGraph } from "../src/core/wire";
import { Preferences } from "../src/core/preferences";
import { loadSettings, localStoragePort } from "../src/platform/storage";
import {
  barkPermission,
  originPattern,
  type Diagnostics,
} from "../src/platform/monitoring";
import { SavedLibrary } from "../src/core/research";
import { AI_KEYS, generateAi } from "../src/platform/ai";
import { aiEndpoint, validateAiConfig, type AiSettings } from "../src/core/ai";
import { validateDownloadRequest } from "../src/core/images";
import { downloadMedia } from "../src/platform/downloads";

const PAGES_KEY = "xtrend-pages:v1";
const ALARM_NAME = "xtrend-local-maintenance";
const SAFE_ERRORS = new Set([
  "barkDisabled",
  "permissionDenied",
  "settingsTooLarge",
  "invalidRequest",
  "libraryFull",
  "invalidLibrary",
  "invalidPrompt",
  "invalidAiConfig",
  "missingAiKey",
  "temporaryUnavailable",
  "refreshConnection",
  "rateLimited",
  "accessDenied",
  "requestFailed",
  "cancelled",
  "unrecognizedResponse",
  "busy",
]);

type PageDiagnostic = Diagnostics["pages"][number];
export type BackgroundSender = {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: { id?: number; windowId?: number };
};
export interface BackgroundDeps {
  storage?: StoragePort;
  loadSettings?: typeof loadSettings;
  session?: Pick<typeof browser.storage.session, "get" | "set"> | undefined;
  local?: Pick<typeof browser.storage.local, "get" | "set">;
  runtimeId?: () => string;
  extensionOrigin?: () => string;
  manifestVersion?: () => string;
  checkPermission?: (origin: string) => Promise<boolean>;
  runAi?: (ai: AiSettings, prompt: unknown) => Promise<{ text: string }>;
  handleNativeTab?: typeof nativeTabMessage;
  cleanupNative?: typeof cleanupNativeTabs;
  download?: typeof downloadMedia;
  fetcher?: typeof fetch;
}

export function createBackgroundHandler(deps: BackgroundDeps = {}) {
  const storage = deps.storage ?? localStoragePort;
  const readSettings = deps.loadSettings ?? loadSettings;
  const checkPermission = deps.checkPermission ?? barkPermission;
  const fetcher = deps.fetcher ?? fetch;
  const preferences = new Preferences(storage),
    cache = new GraphCache(storage),
    library = new SavedLibrary(
      storage,
      async () => (await preferences.read()).savedLimit,
    );
  const engine = new MonitorEngine(
    storage,
    readSettings,
    (hit, settings, batch) =>
      postBark(hit, settings, checkPermission, fetcher, batch),
  );
  let fallbackPages: Record<string, PageDiagnostic> = {};
  let pagesQueue = Promise.resolve();
  const resolveSession = () =>
    "session" in deps ? deps.session : browser.storage?.session;
  const readPages = async (): Promise<Record<string, PageDiagnostic>> => {
    const session = resolveSession();
    if (!session) return { ...fallbackPages };
    const raw = (await session.get(PAGES_KEY))[PAGES_KEY];
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, PageDiagnostic>) }
      : {};
  };
  const writePages = async (map: Record<string, PageDiagnostic>) => {
    const session = resolveSession();
    if (!session) {
      fallbackPages = { ...map };
      return;
    }
    await session.set({ [PAGES_KEY]: map });
  };
  const updatePages = (
    fn: (map: Record<string, PageDiagnostic>) => boolean,
  ) => {
    const run = pagesQueue.then(async () => {
      const map = await readPages();
      if (fn(map)) await writePages(map);
    });
    pagesQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  const maintenance = () =>
    Promise.all([
      engine.flush(),
      cache.prune(),
      (deps.cleanupNative ?? cleanupNativeTabs)(),
    ]);
  const onTabRemoved = async (id: number) => {
    await updatePages((map) => {
      if (!(String(id) in map)) return false;
      delete map[String(id)];
      return true;
    });
    await (deps.cleanupNative ?? cleanupNativeTabs)(id);
  };
  const handleMessage = async (
    message: unknown,
    sender: BackgroundSender,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> => {
    const value = (message ?? {}) as Record<string, any>;
    const runtimeId = (deps.runtimeId ?? (() => browser.runtime.id))();
    const extensionOrigin = (
      deps.extensionOrigin ?? (() => browser.runtime.getURL("/"))
    )();
    const local = deps.local ?? browser.storage.local;
    const extension =
      sender.id === runtimeId && !!sender.url?.startsWith(extensionOrigin);
    const page =
      sender.id === runtimeId &&
      sender.frameId === 0 &&
      sender.tab?.id !== undefined &&
      /^https:\/\/(x\.com|pro\.x\.com)\//.test(sender.url ?? "");
    const work = async () => {
      if (!extension && !page) throw new Error("operationFailed");
      if (
        value.type === "xtrend:native-request" &&
        value.command?.type === "ai" &&
        page
      )
        return (deps.runAi ?? generateAi)(
          (await preferences.read()).ai,
          value.command.prompt,
        );
      if (value.type === "xtrend:ai-config" && extension) {
        const previous = await preferences.read(),
          ai = validateAiConfig(value.ai, previous.template);
        if (ai.provider !== "grok") {
          const url = aiEndpoint(ai[ai.provider].endpoint);
          if (!(await checkPermission(originPattern(url))))
            throw new Error("permissionDenied");
          const keys = ((await local.get(AI_KEYS))[AI_KEYS] ?? {}) as Record<
            string,
            string
          >;
          if (
            ai.provider === "openai" &&
            !keys[url.origin] &&
            !(typeof value.key === "string" && value.key.trim())
          )
            throw new Error("missingAiKey");
          if (
            ai.provider === "openai" &&
            typeof value.key === "string" &&
            value.key.trim()
          ) {
            if (value.key.length > 4096 || /[\r\n]/.test(value.key))
              throw new Error("invalidAiConfig");
            await local.set({
              [AI_KEYS]: { ...keys, [url.origin]: value.key.trim() },
            });
          }
        }
        return preferences.update({ ai });
      }
      if (value.type.startsWith("xtrend:native-") && page)
        return (deps.handleNativeTab ?? nativeTabMessage)(value, sender);
      if (value.type === "xtrend:saved-list") return library.list();
      if (value.type === "xtrend:saved-save") return library.save(value.entry);
      if (value.type === "xtrend:saved-remove") return library.remove(value.id);
      if (value.type === "xtrend:saved-restore")
        return library.restore(value.entries);
      if (value.type === "xtrend:settings-update") {
        if (!extension && value.patch && "ai" in value.patch)
          throw new Error("operationFailed");
        return preferences.update(value.patch);
      }
      if (value.type === "xtrend:bark-config") {
        if (!extension || !value.bark || typeof value.bark !== "object")
          throw new Error("operationFailed");
        const previous = await preferences.read(),
          next = validateBark({ ...previous.bark, ...value.bark });
        if (
          next.enabled &&
          !(await checkPermission(originPattern(barkServer(next.server))))
        )
          throw new Error("permissionDenied");
        return preferences.update({ bark: next }, true);
      }
      if (value.type === "xtrend:cache-clear") return cache.clear();
      if (["xtrend:cache-get", "xtrend:cache-put"].includes(value.type)) {
        if (
          typeof value.account !== "string" ||
          !/^\w{1,50}$/.test(value.account) ||
          typeof value.tweetId !== "string" ||
          !/^\d{1,30}$/.test(value.tweetId) ||
          !["repost", "quote"].includes(value.kind)
        )
          throw new Error("operationFailed");
        if (value.type === "xtrend:cache-get")
          return cache.get(value.account, value.tweetId, value.kind);
        const clean = cleanGraph(value.page);
        if (!clean) throw new Error("operationFailed");
        return cache.put(value.account, value.tweetId, value.kind, clean);
      }
      if (value.type === "xtrend:health-report" && page) {
        const v = value.health ?? {},
          capabilities = v.capabilities ?? {};
        const entry: PageDiagnostic = {
          site: new URL(sender.url!).hostname,
          posts: Number.isInteger(v.posts)
            ? Math.min(1500, Math.max(0, v.posts))
            : 0,
          lastRead:
            typeof v.lastRead === "number" && v.lastRead <= Date.now()
              ? v.lastRead
              : 0,
          capabilities: {
            reposts: capabilities.reposts === true,
            quotes: capabilities.quotes === true,
            grok: capabilities.grok === true,
            temporary: capabilities.temporary === true,
          },
          error: ["monitorFailed", "connectionFailed"].includes(v.error)
            ? v.error
            : "",
        };
        await updatePages((map) => {
          map[String(sender.tab!.id!)] = entry;
          return true;
        });
        return null;
      }
      if (value.type === "xtrend:monitor-hit" && page)
        return engine.record(value.hit);
      if (value.type === "xtrend:media-download") {
        const { urls, filename } = validateDownloadRequest(value);
        return (deps.download ?? downloadMedia)(urls, filename);
      }
      if (!extension) throw new Error("operationFailed");
      if (value.type === "xtrend:diagnostics") {
        await cache.prune();
        const records = await engine.list(),
          settings = await preferences.read(),
          stored = await local.get(null),
          pageMap = await pagesQueue.then(() => readPages());
        return {
          version: (
            deps.manifestVersion ??
            (() => browser.runtime.getManifest().version)
          )(),
          checkedAt: Date.now(),
          storageBytes: new TextEncoder().encode(JSON.stringify(stored)).length,
          monitorCount: records.length,
          barkEnabled: settings.bark.enabled,
          barkPermitted: settings.bark.enabled
            ? await checkPermission(
                originPattern(barkServer(settings.bark.server)),
              )
            : false,
          pages: Object.values(pageMap),
        };
      }
      if (value.type === "xtrend:monitor-list") return engine.list();
      if (value.type === "xtrend:monitor-clear") return engine.clear();
      if (value.type === "xtrend:monitor-flush") return engine.flush();
      if (
        value.type === "xtrend:monitor-retry" &&
        typeof value.key === "string" &&
        value.key.length <= 100
      )
        return engine.retry(value.key);
      if (value.type === "xtrend:bark-test")
        return engine.test({
          id: "0",
          account: "test",
          author: { name: "Xtrend test", handle: "xtrend" },
          url: "https://x.com/",
          views: null,
          velocity: null,
          reasons: ["keyword:connection-test"],
          at: Date.now(),
        });
      throw new Error("operationFailed");
    };
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error && SAFE_ERRORS.has(error.message)
            ? error.message
            : "operationFailed",
      };
    }
  };
  return { handleMessage, onTabRemoved, maintenance };
}

export default defineBackground(() => {
  const handler = createBackgroundHandler();
  const ensureAlarm = async () => {
    if (!(await browser.alarms.get(ALARM_NAME))) {
      await browser.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
    }
  };
  void ensureAlarm().catch(() => {});
  browser.runtime.onInstalled.addListener(() => {
    void ensureAlarm().catch(() => {});
    void handler.maintenance().catch(() => {});
  });
  browser.runtime.onStartup.addListener(() => {
    void ensureAlarm().catch(() => {});
    void handler.maintenance().catch(() => {});
  });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) void handler.maintenance().catch(() => {});
  });
  browser.tabs.onRemoved.addListener((id) => {
    void handler.onTabRemoved(id).catch(() => {});
  });
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (
      !message ||
      typeof message.type !== "string" ||
      !message.type.startsWith("xtrend:")
    )
      return;
    void handler.handleMessage(message, sender).then(sendResponse);
    return true;
  });
});
