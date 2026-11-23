import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ModelPrice {
  input: number; // USD per 1M uncached input tokens
  cacheRead: number; // USD per 1M cached read tokens
  output: number; // USD per 1M output tokens
}

export type PricingMap = Record<string, ModelPrice>;

export const DEFAULT_PRICING: PricingMap = {
  "Gemini 4 Neon": { input: 2.5, cacheRead: 0.25, output: 15.0 },
  "Gemini 4 Hydrogen": { input: 1.25, cacheRead: 0.125, output: 10.0 },
  "Gemini 4 Carbon": { input: 0.5, cacheRead: 0.05, output: 3.0 },
  "Gemini 4 Argon": { input: 0.15, cacheRead: 0.015, output: 0.6 },
  default: { input: 1.25, cacheRead: 0.125, output: 10.0 },
};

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
