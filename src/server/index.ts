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
import { AntigravityAnalyzer, type TimeRange } from "./analyzer.js";
import {
  DEFAULT_PRICING,
  loadPricingConfig,
  resolveDataDir,
  savePricingConfig,
  type PricingMap,
} from "./pricing.js";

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
  return String(n);
}

function buildDashboardPayload(
  analyzer: AntigravityAnalyzer,
  dataDir: string,
  range: TimeRange,
  includeSubagents: boolean
) {
  const pricing = loadPricingConfig(dataDir);
  const dashboard = analyzer.getDashboardData({ range, includeSubagents }, pricing.prices);
  return {
    ...dashboard,
    pricing: {
      prices: pricing.prices,
      defaults: DEFAULT_PRICING,
      isCustom: pricing.isCustom,
      configPath: pricing.configPath,
    },
  };
}

async function main() {
  const dataDir = resolveDataDir(parseCliDataDir(process.argv.slice(2)));
  const analyzer = new AntigravityAnalyzer();

  const server = new McpServer({
    name: "agy-usage-panel",
    version: "0.1.0",
  });

  registerAppResource(
    server,
    "Antigravity 用量与缓存看板",
    APP_URI,
    {
      description: "Antigravity 本地 Token 消耗、等效 API 费用与 Prompt Cache 诊断交互看板",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = resolveAppHtmlPath();
      const html = fs.readFileSync(htmlPath, "utf-8");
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
      title: "Antigravity 用量与缓存",
      description:
        "打开 Antigravity 本地 Token 消耗、等效 API 费用估算、Prompt Cache 命中率与未命中根因分析看板（纯本地只读，不产生网络请求）。",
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
            { type: "aux_pane", title: "用量与缓存" },
            { type: "global", title: "用量与缓存" },
          ],
        },
      },
    },
    async (args) => {
      const range: TimeRange = args?.range ?? "7d";
      const includeSubagents = args?.includeSubagents ?? true;
      const payload = buildDashboardPayload(analyzer, dataDir, range, includeSubagents);
      const { kpi } = payload;
      const hitPct = (kpi.hitRate * 100).toFixed(2);
      const summary = [
        `Antigravity 用量看板已就绪（范围：${range}，含子 Agent：${includeSubagents ? "是" : "否"}）`,
        `- 唯一调用：${kpi.totalCalls.toLocaleString()} 次（会话 ${kpi.conversationCount} 个，已去重 ${kpi.deduplicatedRows} 条）`,
        `- 总输入：${formatCompactTokens(kpi.totalInput)}（命中 ${formatCompactTokens(kpi.cacheRead)} / 未命中 ${formatCompactTokens(kpi.uncachedInput)}，命中率 ${hitPct}%）`,
        `- 总输出：${formatCompactTokens(kpi.totalOutput)}`,
        `- 等效 API 费用估算：$${kpi.estimatedCost.toFixed(2)}（缓存已节省 $${kpi.cacheSavings.toFixed(2)}）`,
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: payload as unknown as Record<string, unknown>,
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
      const payload = buildDashboardPayload(analyzer, dataDir, range, includeSubagents);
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

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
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
