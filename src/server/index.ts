import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { AntigravityAnalyzer, type FastTokenSummary, type TimeRange } from "./analyzer.js";
import {
  AUDIT_BASELINE_PRICING,
  DEFAULT_PRICING,
  loadPricingConfig,
  resolveDataDir,
  savePricingConfig,
  type PricingMap,
} from "./pricing.js";
import {
  runQuotaAudit,
  serializeAuditCsv,
  serializeAuditJson,
  type AuditRunOptions,
} from "./quota-audit-engine.js";
import {
  computeFastQuotaSummary,
  type FastQuotaSummary,
  type GroupTokenWindowStats,
} from "./quota-pace.js";
import { QuotaCollector } from "./quota-collector.js";
import { QuotaStore } from "./quota-store.js";

const APP_URI = "ui://agy-usage/app.html";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseCliDataDir(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
    if (arg === "--data-dir" && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return undefined;
}

function resolveAppHtmlPath(): string {
  return path.resolve(__dirname, "app.html");
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatShanghaiShort(ms: number): string {
  if (!ms || ms <= 86_400_000) return "待重置";
  const d = new Date(ms + 8 * 3_600_000);
  const p = (v: number) => (v < 10 ? `0${v}` : String(v));
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function buildDashboardPayload(
  analyzer: AntigravityAnalyzer,
  dataDir: string,
  range: TimeRange,
  includeSubagents: boolean
) {
  const localLogCapturedAtMs = Date.now();
  const pricing = loadPricingConfig(dataDir);
  const dashboard = analyzer.getDashboardData({ range, includeSubagents }, pricing.prices);
  return {
    ...dashboard,
    meta: {
      ...dashboard.meta,
      localLogCapturedAtMs,
    },
    pricing: {
      prices: pricing.prices,
      defaults: DEFAULT_PRICING,
      isCustom: pricing.isCustom,
      configPath: pricing.configPath,
    },
  };
}

function buildQuotaAuditPayload(
  analyzer: AntigravityAnalyzer,
  store: QuotaStore,
  options?: {
    range?: TimeRange;
    includeSubagents?: boolean;
    groupFilter?: "all" | "gemini" | "3p";
    windowFilter?: "all" | "weekly" | "5h";
    accountFilter?: string;
    planFilter?: string;
  }
) {
  const nowMs = Date.now();
  const range: TimeRange = options?.range ?? "30d";
  const includeSubagents = options?.includeSubagents ?? true;
  let startMs = 0;
  if (range === "today") {
    const d = new Date(nowMs);
    startMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  } else if (range === "7d") {
    startMs = nowMs - 7 * 86_400_000;
  } else if (range === "30d") {
    startMs = nowMs - 30 * 86_400_000;
  }

  const bucketSnaps = store.queryBucketSnapshots({ startMs, endMs: nowMs + 60_000 });
  const rawSnaps = store.queryRawSnapshots({ startMs, endMs: nowMs + 60_000, limit: 2000 });
  const profile = store.getProfile();
  const profileEvents = store.listProfileEvents(startMs, nowMs + 60_000);
  const collectorStatus = store.getCollectorStatus();

  let ledgerCalls: ReturnType<AntigravityAnalyzer["getAuditLedgerCalls"]> = [];
  if (bucketSnaps.length > 0) {
    const minSnapMs = bucketSnaps[0].capturedAtMs;
    const maxSnapMs = bucketSnaps[bucketSnaps.length - 1].capturedAtMs;
    ledgerCalls = analyzer.getAuditLedgerCalls({
      startSec: Math.floor(minSnapMs / 1000) - 1800,
      endSec: Math.ceil(Math.max(maxSnapMs, nowMs) / 1000) + 60,
      includeSubagents,
    });
  }
  const localLogCapturedAtMs = Date.now();

  const auditOpts: AuditRunOptions & { rawSnapshots: typeof rawSnaps } = {
    groupFilter: options?.groupFilter ?? "all",
    windowFilter: options?.windowFilter ?? "all",
    accountFilter: options?.accountFilter ?? "all",
    planFilter: options?.planFilter ?? "all",
    nowMs,
    localLogCapturedAtMs,
    baselinePricing: AUDIT_BASELINE_PRICING,
    rawSnapshots: rawSnaps,
  };

  const report = runQuotaAudit(bucketSnaps, ledgerCalls, profile, profileEvents, auditOpts);
  return {
    report,
    collectorStatus,
    recentSnapshots: rawSnaps.slice(0, 50).map((r) => ({
      id: r.id,
      capturedAtMs: r.capturedAtMs,
      quotaCapturedAtMs: r.quotaCapturedAtMs,
      localLogCapturedAtMs: r.localLogCapturedAtMs,
      localLogLatestCallMs: r.localLogLatestCallMs,
      latencyMs: r.latencyMs,
      status: r.status,
      errorCode: r.errorCode,
      deviceHash: r.deviceHash,
      accountLabel: r.accountLabel,
      planLabel: r.planLabel,
    })),
  };
}

type QuotaPayload = ReturnType<typeof buildQuotaAuditPayload>;
type DashboardPayload = ReturnType<typeof buildDashboardPayload>;
export interface FastPanelPayload {
  tokens: FastTokenSummary;
  quota: FastQuotaSummary;
}

function trimQuotaPayloadForView(payload: QuotaPayload, maxIntervals = 300): QuotaPayload {
  if (payload.report.intervals.length <= maxIntervals && payload.recentSnapshots.length <= 30) {
    return payload;
  }
  return {
    ...payload,
    recentSnapshots: payload.recentSnapshots.slice(0, 30),
    report: {
      ...payload.report,
      intervals: payload.report.intervals.slice(0, maxIntervals),
    },
  };
}

async function main() {
  const dataDir = resolveDataDir(parseCliDataDir(process.argv.slice(2)));
  const analyzer = new AntigravityAnalyzer({
    cacheDbPath: path.join(dataDir, "parse_cache.db"),
  });
  const quotaStore = new QuotaStore(dataDir);

  const dashboardCache = new Map<
    string,
    { fingerprint: string; pricingSig: string; builtAtMs: number; payload: DashboardPayload }
  >();
  const quotaPayloadCache = new Map<
    string,
    { cacheKey: string; builtAtMs: number; payload: QuotaPayload }
  >();
  let fastQuotaCache: {
    builtAtMs: number;
    groupSig: string;
    summary: FastQuotaSummary;
  } | null = null;
  const fastPanelCache = new Map<
    string,
    { builtAtMs: number; rollupVersion: number; quotaAtMs: number | null; payload: FastPanelPayload }
  >();

  let cachedHtml: { mtimeMs: number; html: string } | null = null;
  const readAppHtml = (): string => {
    const htmlPath = resolveAppHtmlPath();
    const mtimeMs = fs.statSync(htmlPath).mtimeMs;
    if (cachedHtml && cachedHtml.mtimeMs === mtimeMs) return cachedHtml.html;
    const html = fs.readFileSync(htmlPath, "utf-8");
    cachedHtml = { mtimeMs, html };
    return html;
  };

  const getFastQuota = (groupTokens: GroupTokenWindowStats, forceRefresh = false): FastQuotaSummary => {
    const nowMs = Date.now();
    const groupSig = `${groupTokens.gemini.tokens24h}|${groupTokens.gemini.tokensCycle7d}|${groupTokens["3p"].tokens24h}|${groupTokens["3p"].tokensCycle7d}`;
    if (
      !forceRefresh &&
      fastQuotaCache &&
      fastQuotaCache.groupSig === groupSig &&
      nowMs - fastQuotaCache.builtAtMs < 30_000
    ) {
      return fastQuotaCache.summary;
    }
    const inputs = quotaStore.queryFastPaceInputs(nowMs);
    const summary = computeFastQuotaSummary(inputs, groupTokens, nowMs);
    fastQuotaCache = { builtAtMs: nowMs, groupSig, summary };
    return summary;
  };

  const getFastPanelData = (
    range: TimeRange,
    includeSubagents: boolean,
    options?: { forceScan?: boolean }
  ): FastPanelPayload => {
    const key = `${range}|${includeSubagents ? 1 : 0}`;
    const forceScan = Boolean(options?.forceScan);
    const nowMs = Date.now();
    const hit = fastPanelCache.get(key);
    if (!forceScan && hit && nowMs - hit.builtAtMs < 5_000) {
      return hit.payload;
    }

    const tokens = analyzer.getFastTokenSummary({ range, includeSubagents, forceScan });
    const groupTokens: GroupTokenWindowStats = {
      gemini: {
        tokens24h: tokens.groupTokens24h.gemini,
        tokensCycle7d: tokens.groupTokensCycle7d.gemini,
      },
      "3p": {
        tokens24h: tokens.groupTokens24h["3p"],
        tokensCycle7d: tokens.groupTokensCycle7d["3p"],
      },
    };
    const quota = getFastQuota(groupTokens, forceScan);
    const payload: FastPanelPayload = { tokens, quota };
    fastPanelCache.set(key, {
      builtAtMs: nowMs,
      rollupVersion: tokens.meta.rollupVersion,
      quotaAtMs: quota.officialQuotaCapturedAtMs,
      payload,
    });
    return payload;
  };

  const getCachedDashboard = (range: TimeRange, includeSubagents: boolean): DashboardPayload => {
    const key = `${range}|${includeSubagents ? 1 : 0}`;
    const fp = analyzer.getConversationDirFingerprint();
    const pricing = loadPricingConfig(dataDir);
    const pricingSig = JSON.stringify(pricing.prices);
    const now = Date.now();
    const hit = dashboardCache.get(key);
    if (hit && hit.fingerprint === fp && hit.pricingSig === pricingSig && now - hit.builtAtMs < 60_000) {
      return hit.payload;
    }
    const payload = buildDashboardPayload(analyzer, dataDir, range, includeSubagents);
    dashboardCache.set(key, { fingerprint: fp, pricingSig, builtAtMs: now, payload });
    return payload;
  };

  const getCachedQuotaAudit = (
    options?: {
      range?: TimeRange;
      includeSubagents?: boolean;
      groupFilter?: "all" | "gemini" | "3p";
      windowFilter?: "all" | "weekly" | "5h";
      accountFilter?: string;
      planFilter?: string;
    },
    trimIntervals = 300
  ): QuotaPayload => {
    const range: TimeRange = options?.range ?? "7d";
    const includeSubagents = options?.includeSubagents ?? true;
    const groupFilter = options?.groupFilter ?? "all";
    const windowFilter = options?.windowFilter ?? "all";
    const accountFilter = options?.accountFilter ?? "all";
    const planFilter = options?.planFilter ?? "all";

    const fp = analyzer.getConversationDirFingerprint();
    const status = quotaStore.getCollectorStatus();
    const profile = quotaStore.getProfile();
    const slotKey = `${range}|${includeSubagents ? 1 : 0}|${groupFilter}|${windowFilter}|${accountFilter}|${planFilter}`;
    const fullSig = `${fp}|${status.totalSnapshots}|${status.lastPollMs}|${profile.updatedAtMs}`;
    const now = Date.now();
    const hit = quotaPayloadCache.get(slotKey);
    if (hit && hit.cacheKey === fullSig && now - hit.builtAtMs < 60_000) {
      return trimIntervals > 0 ? trimQuotaPayloadForView(hit.payload, trimIntervals) : hit.payload;
    }
    const payload = buildQuotaAuditPayload(analyzer, quotaStore, {
      range,
      includeSubagents,
      groupFilter,
      windowFilter,
      accountFilter,
      planFilter,
    });
    quotaPayloadCache.set(slotKey, { cacheKey: fullSig, builtAtMs: now, payload });
    return trimIntervals > 0 ? trimQuotaPayloadForView(payload, trimIntervals) : payload;
  };

  const prewarmDefaultSnapshots = () => {
    try {
      getFastPanelData("7d", true);
    } catch {
      // ignore background warm errors
    }
  };

  const quotaCollector = new QuotaCollector(quotaStore, {
    getLastActivityMs: () => analyzer.getLastActivityMs(),
    getLocalLogSyncMeta: () => ({
      capturedAtMs: Date.now(),
      latestCallMs: analyzer.getLastActivityMs(),
    }),
    onSnapshotRecorded: () => {
      quotaPayloadCache.clear();
      fastQuotaCache = null;
      fastPanelCache.clear();
      prewarmDefaultSnapshots();
    },
  });
  quotaCollector.start();

  const server = new McpServer({
    name: "agy-usage-panel",
    version: "0.1.0",
  });

  registerAppResource(
    server,
    "Antigravity 额度与用量看板",
    APP_URI,
    {
      description: "Antigravity 额度、刷新时间、消耗速度、续航预测与 Token 消耗看板",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = readAppHtml();
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    }
  );

  registerAppTool(
    server,
    "open_usage_dashboard",
    {
      title: "Antigravity 额度与用量",
      description:
        "打开 Antigravity 额度、刷新时间、消耗速度、能否用到重置、每天建议消耗量与 Token 消耗看板。",
      inputSchema: {
        range: z
          .enum(["today", "7d", "30d", "all"])
          .optional()
          .describe("统计时间范围：today / 7d / 30d / all，默认 7d"),
        includeSubagents: z
          .boolean()
          .optional()
          .describe("是否包含子 Agent / Swarm 调用统计，默认 true"),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "额度与用量" },
            { type: "global", title: "额度与用量" },
          ],
        },
      },
    },
    async (args) => {
      const range: TimeRange = args?.range ?? "7d";
      const includeSubagents = args?.includeSubagents ?? true;
      const panel = getFastPanelData(range, includeSubagents);
      const { kpi } = panel.tokens;
      const hitPct = (kpi.hitRate * 100).toFixed(1);
      const weeklyLines = panel.quota.buckets
        .filter((b) => b.window === "weekly")
        .map(
          (b) =>
            `- ${b.groupKey === "gemini" ? "Gemini" : "Claude/GPT"} 周额度：余 ${b.remainingPct.toFixed(1)}%（${formatShanghaiShort(b.resetTimeMs)} Asia/Shanghai 重置）｜消耗 ${b.effectiveRatePctPerDay.toFixed(1)}%/天｜建议 ≤${b.suggestedDailyPct.toFixed(1)}%/天｜${b.verdictText}`
        );
      const quotaSummary =
        weeklyLines.length > 0
          ? weeklyLines
          : ["- 官方额度：后台自动采集中，可在面板查看最新快照"];
      const summary = [
        `Antigravity 额度与 Token 看板已就绪（范围：${range}，含子 Agent：${includeSubagents ? "是" : "否"}）`,
        ...quotaSummary,
        `- Token 消耗：总计 ${formatCompactTokens(kpi.totalTokens)}（输入 ${formatCompactTokens(kpi.totalInput)}，命中 ${hitPct}% / 输出 ${formatCompactTokens(kpi.totalOutput)} / 调用 ${kpi.totalCalls.toLocaleString()} 次）`,
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: panel as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "get_panel_data",
    {
      title: "极速查询额度与 Token 看板数据",
      description: "供 MCP App 前端单次拉取额度续航与 Token 统计数据。",
      inputSchema: {
        range: z.enum(["today", "7d", "30d", "all"]).optional(),
        includeSubagents: z.boolean().optional(),
        forceScan: z.boolean().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const range: TimeRange = args?.range ?? "7d";
      const includeSubagents = args?.includeSubagents ?? true;
      const panel = getFastPanelData(range, includeSubagents, {
        forceScan: Boolean(args?.forceScan),
      });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: panel as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "get_dashboard_data",
    {
      title: "查询用量看板数据",
      description: "供 MCP App 前端按时间范围与子 Agent 过滤刷新看板数据。",
      inputSchema: {
        range: z.enum(["today", "7d", "30d", "all"]).optional(),
        includeSubagents: z.boolean().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const range: TimeRange = args?.range ?? "7d";
      const includeSubagents = args?.includeSubagents ?? true;
      const payload = getCachedDashboard(range, includeSubagents);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "get_conversation_detail",
    {
      title: "查询单会话逐轮缓存详情",
      description: "供 MCP App 前端查看单个会话的逐轮上下文体积、缓存命中率、切模型与 /compact 事件。",
      inputSchema: {
        conversationId: z.string().min(1),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const pricing = loadPricingConfig(dataDir);
      const detail = analyzer.getConversationDetail(args.conversationId, pricing.prices);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: detail as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "get_disk_cache_stats",
    {
      title: "查询本机 Antigravity 磁盘缓存占用",
      description: "供 MCP App 前端只读统计本地纯缓存与持久化数据占用空间。",
      inputSchema: {},
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async () => {
      const stats = analyzer.getDiskCacheStats();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: stats as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "save_pricing_config",
    {
      title: "保存等效 API 单价配置",
      description: "供 MCP App 前端保存或重置等效 API 单价表到 PLUGIN_DATA/pricing.json。",
      inputSchema: {
        prices: z
          .record(
            z.string().min(1).max(128),
            z.object({
              input: z.number().finite().min(0).max(10000),
              cacheRead: z.number().finite().min(0).max(10000),
              output: z.number().finite().min(0).max(10000),
            })
          )
          .optional(),
        resetToDefault: z.boolean().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const next = savePricingConfig(
        dataDir,
        (args.prices as PricingMap | undefined) ?? null,
        Boolean(args.resetToDefault)
      );
      dashboardCache.clear();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          prices: next.prices,
          defaults: DEFAULT_PRICING,
          isCustom: next.isCustom,
          configPath: next.configPath,
        },
      };
    }
  );

  registerAppTool(
    server,
    "get_quota_audit_data",
    {
      title: "查询额度审计报告",
      description: "供 MCP App 前端获取额度快照、周期识别、有效容量推算、异常事件与耗尽预测。",
      inputSchema: {
        range: z.enum(["today", "7d", "30d", "all"]).optional(),
        includeSubagents: z.boolean().optional(),
        groupFilter: z.enum(["all", "gemini", "3p"]).optional(),
        windowFilter: z.enum(["all", "weekly", "5h"]).optional(),
        accountFilter: z.string().max(64).optional(),
        planFilter: z.string().max(64).optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const payload = getCachedQuotaAudit(args, 300);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "refresh_quota_snapshot",
    {
      title: "立即采集官方额度快照",
      description: "手动触发一次 agy usage --json 只读采集并更新最新额度审计报告。",
      inputSchema: {
        force: z.boolean().optional(),
        range: z.enum(["today", "7d", "30d", "all"]).optional(),
        includeSubagents: z.boolean().optional(),
        groupFilter: z.enum(["all", "gemini", "3p"]).optional(),
        windowFilter: z.enum(["all", "weekly", "5h"]).optional(),
        accountFilter: z.string().max(64).optional(),
        planFilter: z.string().max(64).optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const collectResult = await quotaCollector.collectNow({ force: args.force ?? true });
      quotaPayloadCache.clear();
      fastQuotaCache = null;
      fastPanelCache.clear();
      const range: TimeRange = args?.range ?? "7d";
      const includeSubagents = args?.includeSubagents ?? true;
      const panel = getFastPanelData(range, includeSubagents, { forceScan: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          collectResult,
          panel,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "update_quota_audit_profile",
    {
      title: "更新额度审计账户与阈值配置",
      description: "更新当前设备标注的账户/套餐标签、疑似缩水告警阈值、对账率门槛与结算偏置。",
      inputSchema: {
        accountLabel: z.string().min(1).max(64).optional(),
        planLabel: z.string().min(1).max(64).optional(),
        shrinkAlertPct: z.number().finite().min(2).max(60).optional(),
        closureMinPct: z.number().finite().min(50).max(99).optional(),
        settlementLagSec: z.number().finite().min(0).max(120).optional(),
        note: z.string().max(200).optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const profile = quotaStore.updateProfile(args);
      quotaPayloadCache.clear();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { profile } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "export_quota_audit",
    {
      title: "导出额度审计数据 (CSV/JSON)",
      description: "导出当前筛选条件下的额度审计区间明细与报告。",
      inputSchema: {
        format: z.enum(["csv", "json"]),
        range: z.enum(["today", "7d", "30d", "all"]).optional(),
        includeSubagents: z.boolean().optional(),
        groupFilter: z.enum(["all", "gemini", "3p"]).optional(),
        windowFilter: z.enum(["all", "weekly", "5h"]).optional(),
        accountFilter: z.string().max(64).optional(),
        planFilter: z.string().max(64).optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const payload = getCachedQuotaAudit(args, 0);
      const content =
        args.format === "csv"
          ? serializeAuditCsv(payload.report)
          : serializeAuditJson(payload.report);
      const ext = args.format === "csv" ? "csv" : "json";
      const mimeType = args.format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8";
      const filename = `agy-quota-audit-${new Date().toISOString().slice(0, 10)}.${ext}`;
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          filename,
          mimeType,
          content,
        },
      };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Non-blocking background prewarm and adaptive periodic cache refresh
  let bgTimer: NodeJS.Timeout | null = null;
  const scheduleBgRefresh = () => {
    const delay = quotaCollector.computeAdaptiveIntervalMs();
    bgTimer = setTimeout(() => {
      prewarmDefaultSnapshots();
      scheduleBgRefresh();
    }, delay);
    bgTimer.unref?.();
  };
  const initWarmTimer = setTimeout(() => {
    prewarmDefaultSnapshots();
    scheduleBgRefresh();
  }, 20);
  initWarmTimer.unref?.();

  const shutdown = () => {
    clearTimeout(initWarmTimer);
    if (bgTimer) clearTimeout(bgTimer);
    quotaCollector.stop();
    quotaStore.close();
    analyzer.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
}

main().catch((err) => {
  console.error("[agy-usage-panel] fatal:", err);
  process.exit(1);
});
