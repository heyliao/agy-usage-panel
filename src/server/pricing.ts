import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ModelPrice {
  input: number; // USD per 1M uncached input tokens
  cacheRead: number; // USD per 1M cached read tokens
  output: number; // USD per 1M output tokens
}

export type PricingMap = Record<string, ModelPrice>;

export type QuotaGroupKey = "gemini" | "3p" | "other";

export const AUDIT_PRICING_VERSION = "v1-2026-12";

export const DEFAULT_PRICING: PricingMap = {
  "Gemini 4 Neon": { input: 2.5, cacheRead: 0.25, output: 15.0 },
  "Gemini 4 Hydrogen": { input: 1.25, cacheRead: 0.125, output: 10.0 },
  "Gemini 4 Carbon": { input: 0.5, cacheRead: 0.05, output: 3.0 },
  "Gemini 4 Argon": { input: 0.15, cacheRead: 0.015, output: 0.6 },
  "Claude Opus 5.5": { input: 5.0, cacheRead: 0.5, output: 25.0 },
  "Claude Sonnet 5.5": { input: 3.0, cacheRead: 0.3, output: 15.0 },
  default: { input: 1.25, cacheRead: 0.125, output: 10.0 },
};

export const AUDIT_BASELINE_PRICING: Readonly<PricingMap> = Object.freeze(
  structuredClone(DEFAULT_PRICING)
);

export interface PricingConfigState {
  prices: PricingMap;
  isCustom: boolean;
  configPath: string;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PRICING_ENTRIES = 100;
const MAX_KEY_LENGTH = 128;
const MAX_PRICE_PER_MILLION = 10000;

export function resolveDataDir(cliDataDir?: string): string {
  if (cliDataDir && cliDataDir.trim()) {
    return path.resolve(cliDataDir.trim());
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-usage-panel");
}

function normalizePricingMap(raw: unknown): PricingMap {
  const result: PricingMap = structuredClone(DEFAULT_PRICING);
  if (!raw || typeof raw !== "object") return result;

  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || key.length > MAX_KEY_LENGTH || FORBIDDEN_KEYS.has(key)) continue;
    if (!Object.hasOwn(result, key) && Object.keys(result).length >= MAX_PRICING_ENTRIES) {
      continue;
    }
    if (!v || typeof v !== "object") continue;
    const obj = v as Record<string, unknown>;
    const input = Number(obj.input);
    const cacheRead = Number(obj.cacheRead);
    const output = Number(obj.output);
    if (
      Number.isFinite(input) &&
      input >= 0 &&
      input <= MAX_PRICE_PER_MILLION &&
      Number.isFinite(cacheRead) &&
      cacheRead >= 0 &&
      cacheRead <= MAX_PRICE_PER_MILLION &&
      Number.isFinite(output) &&
      output >= 0 &&
      output <= MAX_PRICE_PER_MILLION
    ) {
      result[key] = {
        input: Math.round(input * 10000) / 10000,
        cacheRead: Math.round(cacheRead * 10000) / 10000,
        output: Math.round(output * 10000) / 10000,
      };
    }
  }
  return result;
}

export function loadPricingConfig(dataDir: string): PricingConfigState {
  const configPath = path.join(dataDir, "pricing.json");
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      return {
        prices: normalizePricingMap(parsed),
        isCustom: true,
        configPath,
      };
    }
  } catch {
    // Fall back silently to defaults on corrupted file
  }
  return {
    prices: structuredClone(DEFAULT_PRICING),
    isCustom: false,
    configPath,
  };
}

export function savePricingConfig(
  dataDir: string,
  prices: PricingMap | null,
  resetToDefault = false
): PricingConfigState {
  const configPath = path.join(dataDir, "pricing.json");
  if (resetToDefault || !prices) {
    try {
      if (fs.existsSync(configPath)) {
        fs.unlinkSync(configPath);
      }
    } catch {
      // ignore
    }
    return {
      prices: structuredClone(DEFAULT_PRICING),
      isCustom: false,
      configPath,
    };
  }

  const normalized = normalizePricingMap(prices);
  fs.mkdirSync(dataDir, { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2) + "\n", {
      encoding: "utf-8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
  return {
    prices: normalized,
    isCustom: true,
    configPath,
  };
}

export function matchModelPrice(modelName: string, prices: PricingMap): ModelPrice {
  if (Object.hasOwn(prices, modelName)) return prices[modelName];
  const lower = modelName.toLowerCase();

  // Exact prefix / family match (handles "Gemini 4 Hydrogen (High)", "Orchestrator (Neon)", etc.)
  const families: Array<[string, string]> = [
    ["neon", "Gemini 4 Neon"],
    ["hydrogen", "Gemini 4 Hydrogen"],
    ["carbon", "Gemini 4 Carbon"],
    ["argon", "Gemini 4 Argon"],
    ["opus", "Claude Opus 5.5"],
    ["sonnet", "Claude Sonnet 5.5"],
  ];

  // Check custom keys first (excluding "default")
  for (const [key, price] of Object.entries(prices)) {
    if (key === "default") continue;
    if (lower.includes(key.toLowerCase())) {
      return price;
    }
  }

  for (const [needle, canonical] of families) {
    if (lower.includes(needle) && Object.hasOwn(prices, canonical)) {
      return prices[canonical];
    }
  }

  return (Object.hasOwn(prices, "default") ? prices.default : undefined) ?? DEFAULT_PRICING.default;
}

export function classifyQuotaGroup(modelName: string): QuotaGroupKey {
  const lower = modelName.toLowerCase();
  if (
    lower.includes("claude") ||
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("haiku") ||
    lower.includes("gpt") ||
    /\bo[134](?:\b|-)/.test(lower)
  ) {
    return "3p";
  }
  if (
    lower.includes("gemini") ||
    lower.includes("orchestrator") ||
    lower.includes("neon") ||
    lower.includes("hydrogen") ||
    lower.includes("carbon") ||
    lower.includes("argon")
  ) {
    return "gemini";
  }
  return "other";
}

export function normalizeModelFamily(modelName: string): string {
  const trimmed = modelName.trim();
  if (!trimmed) return "unknown";
  return trimmed
    .replace(/\s*\((?:high|medium|low|xhigh|max|fast|orchestrator)\)\s*$/i, "")
    .trim();
}
