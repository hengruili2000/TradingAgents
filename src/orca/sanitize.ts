// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Fail-closed sanitizer and validator for anonymized portfolio and context inputs.
 * Never echoes matched sensitive values in diagnostics.
 */
import { promises as fs } from "node:fs";
import { extname } from "node:path";
import { z } from "zod";
import { toErr, toOut } from "../cli/output.js";
import { errorText } from "../contracts/index.js";

export type SanitizeViolation = {
  rule: "ibkr_account_id" | "sensitive_field" | "raw_currency_amount" | "secret_token";
  message: string;
};

export type NormalizedHolding = {
  symbol: string;
  weight: number;
  rawWeight: number;
  note?: string;
};

export type NormalizedPortfolio = {
  benchmark?: string;
  asOf?: string;
  holdings: NormalizedHolding[];
  notes?: string[];
  totalRawWeight: number;
};

export type SanitizeResult =
  | {
      ok: true;
      kind: "portfolio";
      portfolio: NormalizedPortfolio;
    }
  | {
      ok: true;
      kind: "text";
      bytes: number;
      lines: number;
    }
  | {
      ok: false;
      reason: string;
      violations: SanitizeViolation[];
    };

const IBKR_ACCOUNT_ID = /\b(?:DU|DF|[UFD])\d{6,10}\b/;

const SENSITIVE_FIELD_NAMES = [
  "accountId",
  "account_id",
  "accountNumber",
  "account_number",
  "netLiquidation",
  "net_liquidation",
  "totalCashValue",
  "total_cash_value",
  "cashBalance",
  "cash_balance",
  "buyingPower",
  "buying_power",
  "excessLiquidity",
  "excess_liquidity",
  "realizedPnl",
  "realized_pnl",
  "unrealizedPnl",
  "unrealized_pnl",
  "execId",
  "exec_id",
  "orderId",
  "order_id",
  "commission",
  "apiKey",
  "api_key",
  "secret",
  "password",
  "accessToken",
  "access_token",
] as const;

const SENSITIVE_FIELD_PATTERN = new RegExp(`\\b(?:${SENSITIVE_FIELD_NAMES.join("|")})\\b`, "i");

const CURRENCY_SYMBOL_AMOUNT = /(?:US|HK|CN|CA|AU|SG|NZ)?[$€£¥]\s*\d[\d,]*(?:\.\d+)?/;
const CURRENCY_CODE_PREFIX = /\b(?:USD|EUR|GBP|JPY|CNY|CNH|HKD|CAD|AUD|CHF|SGD)\s*\d[\d,]*(?:\.\d+)?\b/i;
const CURRENCY_CODE_SUFFIX = /\b\d[\d,]*(?:\.\d+)?\s*(?:USD|EUR|GBP|JPY|CNY|CNH|HKD|CAD|AUD|CHF|SGD)\b/i;

const SECRET_TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAIza[A-Za-z0-9_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
];

const holdingSchema = z
  .object({
    symbol: z.string().trim().min(1, "symbol must be a non-empty string"),
    weight: z
      .number()
      .finite("weight must be a finite number")
      .gt(0, "weight must be greater than 0")
      .lte(100, "weight must be at most 100"),
    note: z.string().optional(),
  })
  .strict();

const portfolioSchema = z
  .object({
    benchmark: z.string().trim().min(1).optional(),
    asOf: z.string().trim().min(1).optional(),
    holdings: z.array(holdingSchema).min(1, "holdings must contain at least one entry"),
    notes: z.array(z.string()).optional(),
  })
  .strict();

/** Scan raw text for prohibited identifiers, sensitive fields, raw currency amounts, or secret tokens. */
export function scanSensitiveText(text: string): SanitizeViolation[] {
  const violations: SanitizeViolation[] = [];
  if (IBKR_ACCOUNT_ID.test(text)) {
    violations.push({
      rule: "ibkr_account_id",
      message: "Rejected by rule ibkr_account_id: input contains an IBKR account identifier.",
    });
  }
  if (SENSITIVE_FIELD_PATTERN.test(text)) {
    violations.push({
      rule: "sensitive_field",
      message:
        "Rejected by rule sensitive_field: input contains a prohibited account, ledger, or secret field name.",
    });
  }
  if (
    CURRENCY_SYMBOL_AMOUNT.test(text) ||
    CURRENCY_CODE_PREFIX.test(text) ||
    CURRENCY_CODE_SUFFIX.test(text)
  ) {
    violations.push({
      rule: "raw_currency_amount",
      message:
        "Rejected by rule raw_currency_amount: input contains raw currency amounts; use dimensionless weights only.",
    });
  }
  if (SECRET_TOKEN_PATTERNS.some((pattern) => pattern.test(text))) {
    violations.push({
      rule: "secret_token",
      message: "Rejected by rule secret_token: input contains an API key or secret token pattern.",
    });
  }
  return violations;
}

/** Validate and normalize a parsed portfolio object. */
export function normalizePortfolioObject(value: unknown): SanitizeResult {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return {
      ok: false,
      reason: "Portfolio input is not serializable JSON.",
      violations: [],
    };
  }
  const violations = scanSensitiveText(serialized);
  if (violations.length > 0) {
    return {
      ok: false,
      reason: violations.map((v) => v.message).join(" "),
      violations,
    };
  }
  const parsed = portfolioSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      reason: `Invalid portfolio schema: ${z.prettifyError(parsed.error)}`,
      violations: [],
    };
  }
  const data = parsed.data;
  const totalRawWeight = data.holdings.reduce((sum, item) => sum + item.weight, 0);
  if (!Number.isFinite(totalRawWeight) || totalRawWeight <= 0) {
    return {
      ok: false,
      reason: "Invalid portfolio weights: total weight must be a positive finite number.",
      violations: [],
    };
  }
  const holdings: NormalizedHolding[] = data.holdings.map((item) => ({
    symbol: item.symbol,
    weight: item.weight / totalRawWeight,
    rawWeight: item.weight,
    ...(item.note !== undefined ? { note: item.note } : {}),
  }));
  const portfolio: NormalizedPortfolio = {
    ...(data.benchmark !== undefined ? { benchmark: data.benchmark } : {}),
    ...(data.asOf !== undefined ? { asOf: data.asOf } : {}),
    holdings,
    ...(data.notes !== undefined ? { notes: data.notes } : {}),
    totalRawWeight,
  };
  return { ok: true, kind: "portfolio", portfolio };
}

/** Fail-closed sanitization of raw file/string content (JSON portfolio or plain text/Markdown). */
export function sanitizeContent(
  text: string,
  { expectJson = false }: { expectJson?: boolean } = {},
): SanitizeResult {
  if (!text.trim()) {
    return {
      ok: false,
      reason: "Input is empty.",
      violations: [],
    };
  }
  const violations = scanSensitiveText(text);
  if (violations.length > 0) {
    return {
      ok: false,
      reason: violations.map((v) => v.message).join(" "),
      violations,
    };
  }

  const trimmed = text.trim();
  const looksLikeJson = expectJson || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksLikeJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      if (expectJson) {
        return {
          ok: false,
          reason: `Invalid JSON: ${errorText(error)}`,
          violations: [],
        };
      }
      return {
        ok: true,
        kind: "text",
        bytes: Buffer.byteLength(text, "utf8"),
        lines: text.split(/\r?\n/).length,
      };
    }
    if (
      expectJson ||
      (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "holdings" in parsed)
    ) {
      return normalizePortfolioObject(parsed);
    }
  }

  return {
    ok: true,
    kind: "text",
    bytes: Buffer.byteLength(text, "utf8"),
    lines: text.split(/\r?\n/).length,
  };
}

/** Read and sanitize a file on disk; rejects directories, unreadable files, and empty files. */
export async function sanitizeFile(filePath: string): Promise<SanitizeResult> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    return {
      ok: false,
      reason: `Cannot read file: ${errorText(error)}`,
      violations: [],
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      reason: "Input path is not a regular file.",
      violations: [],
    };
  }
  let text: string;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    return {
      ok: false,
      reason: `Cannot read file: ${errorText(error)}`,
      violations: [],
    };
  }
  const expectJson = extname(filePath).toLowerCase() === ".json";
  return sanitizeContent(text, { expectJson });
}

export function formatSanitizeSummary(result: Extract<SanitizeResult, { ok: true }>): string {
  if (result.kind === "text") {
    return `Sanitize OK (text): ${result.lines} line${result.lines === 1 ? "" : "s"}, ${result.bytes} bytes.`;
  }
  const { portfolio } = result;
  const headerParts = [
    `Sanitize OK (portfolio): ${portfolio.holdings.length} holding${portfolio.holdings.length === 1 ? "" : "s"}`,
    ...(portfolio.benchmark ? [`benchmark ${portfolio.benchmark}`] : []),
    ...(portfolio.asOf ? [`as of ${portfolio.asOf}`] : []),
  ];
  const lines = [
    headerParts.join(", "),
    ...portfolio.holdings.map(
      (h) =>
        `  - ${h.symbol}: ${(h.weight * 100).toFixed(2)}% (weight=${h.weight.toFixed(6)}, raw=${h.rawWeight})${h.note ? ` [${h.note}]` : ""}`,
    ),
  ];
  return lines.join("\n");
}

/** CLI handler for `tradingagents sanitize <file> [--json]`. */
export async function runSanitizeCommand(filePath: string, { json }: { json: boolean }): Promise<number> {
  const result = await sanitizeFile(filePath);
  if (!result.ok) {
    if (json) {
      toOut(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      toErr(`${result.reason}\n`);
    }
    return 2;
  }
  if (json) {
    toOut(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    toOut(`${formatSanitizeSummary(result)}\n`);
  }
  return 0;
}
