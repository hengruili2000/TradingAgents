// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * FRED public CSV provider for `macroSeries`: zero API key required. Fetches
 * `https://fred.stlouisfed.org/graph/fredgraph.csv?id=<ID>` with a curated searchable catalog of
 * core US macro and interest-rate series plus direct uppercase FRED series ID support.
 */

import { errorText } from "../../contracts/index.js";
import { REQUEST_MS } from "../../contracts/limits.js";
import type {
  Call,
  DataProvider,
  SeriesMeta,
  SeriesObservation,
  SeriesObservations,
} from "../capabilities.js";
import { DataError } from "../errors.js";

const NAME = "FRED";

type CatalogSeries = {
  id: string;
  name: string;
  frequency: "daily" | "weekly" | "monthly" | "quarterly";
  periodKind: "day" | "week" | "month" | "quarter";
  unitKind: "percent" | "percentage_points" | "index" | "level";
  unitLabel: string;
  seasonalAdjustment: string;
  aliases: readonly string[];
};

const CATALOG: readonly CatalogSeries[] = [
  {
    id: "FEDFUNDS",
    name: "Federal Funds Effective Rate",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["fed funds", "federal funds", "policy rate", "fomc rate"],
  },
  {
    id: "EFFR",
    name: "Effective Federal Funds Rate (Daily)",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["effective fed funds", "daily fed funds"],
  },
  {
    id: "SOFR",
    name: "Secured Overnight Financing Rate (SOFR)",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["sofr", "overnight rate"],
  },
  {
    id: "DTB3",
    name: "3-Month Treasury Bill Secondary Market Rate",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["3m t-bill", "3-month treasury", "t-bill", "tbill", "risk-free rate"],
  },
  {
    id: "DGS2",
    name: "2-Year Treasury Constant Maturity Rate",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["2-year treasury", "2y treasury", "2 year yield", "us2y"],
  },
  {
    id: "DGS5",
    name: "5-Year Treasury Constant Maturity Rate",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["5-year treasury", "5y treasury", "5 year yield", "us5y"],
  },
  {
    id: "DGS10",
    name: "10-Year Treasury Constant Maturity Rate",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["10-year treasury", "10-year treasury yield", "10y treasury", "10 year yield", "us10y"],
  },
  {
    id: "DGS30",
    name: "30-Year Treasury Constant Maturity Rate",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["30-year treasury", "30y treasury", "30 year yield", "us30y"],
  },
  {
    id: "T10Y2Y",
    name: "10-Year Treasury Minus 2-Year Treasury Spread",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percentage_points",
    unitLabel: "percentage points",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["2s10s", "10y-2y", "yield curve spread", "10y 2y spread"],
  },
  {
    id: "T10Y3M",
    name: "10-Year Treasury Minus 3-Month Treasury Spread",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percentage_points",
    unitLabel: "percentage points",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["10y-3m", "3m10y", "10y 3m spread"],
  },
  {
    id: "T10YIE",
    name: "10-Year Breakeven Inflation Rate",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["10y breakeven", "breakeven inflation", "tips breakeven"],
  },
  {
    id: "DFII10",
    name: "10-Year Treasury Inflation-Indexed (Real) Yield",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["10y real yield", "tips yield", "real rate"],
  },
  {
    id: "BAMLH0A0HYM2",
    name: "ICE BofA US High Yield Index Option-Adjusted Spread",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percentage_points",
    unitLabel: "percentage points",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["high yield spread", "hy oas", "credit spread", "junk bond spread"],
  },
  {
    id: "BAMLC0A0CM",
    name: "ICE BofA US Corporate Index Option-Adjusted Spread",
    frequency: "daily",
    periodKind: "day",
    unitKind: "percentage_points",
    unitLabel: "percentage points",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["investment grade spread", "ig oas", "corporate credit spread"],
  },
  {
    id: "CPIAUCSL",
    name: "Consumer Price Index for All Urban Consumers (CPI)",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "index",
    unitLabel: "index 1982-1984=100",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["cpi", "headline cpi", "inflation", "consumer price index"],
  },
  {
    id: "CPILFESL",
    name: "Consumer Price Index: All Items Less Food and Energy (Core CPI)",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "index",
    unitLabel: "index 1982-1984=100",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["core cpi", "core inflation"],
  },
  {
    id: "PCEPI",
    name: "Personal Consumption Expenditures Price Index (PCE)",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "index",
    unitLabel: "index 2017=100",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["pce", "pce inflation", "headline pce"],
  },
  {
    id: "PCEPILFE",
    name: "Personal Consumption Expenditures Excluding Food and Energy (Core PCE)",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "index",
    unitLabel: "index 2017=100",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["core pce", "fed inflation"],
  },
  {
    id: "UNRATE",
    name: "Unemployment Rate",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["unemployment", "unemployment rate", "jobless rate"],
  },
  {
    id: "PAYEMS",
    name: "All Employees, Total Nonfarm (Nonfarm Payrolls)",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "level",
    unitLabel: "thousands of persons",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["payrolls", "nonfarm payrolls", "nfp", "employment"],
  },
  {
    id: "ICSA",
    name: "Initial Jobless Claims",
    frequency: "weekly",
    periodKind: "week",
    unitKind: "level",
    unitLabel: "number",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["initial claims", "jobless claims", "weekly claims"],
  },
  {
    id: "GDPC1",
    name: "Real Gross Domestic Product",
    frequency: "quarterly",
    periodKind: "quarter",
    unitKind: "level",
    unitLabel: "billions of chained 2017 dollars",
    seasonalAdjustment: "seasonally adjusted annual rate",
    aliases: ["gdp", "real gdp", "us gdp"],
  },
  {
    id: "RSAFS",
    name: "Advance Retail Sales: Retail Trade and Food Services",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "level",
    unitLabel: "millions of dollars",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["retail sales", "consumer spending"],
  },
  {
    id: "INDPRO",
    name: "Industrial Production: Total Index",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "index",
    unitLabel: "index 2017=100",
    seasonalAdjustment: "seasonally adjusted",
    aliases: ["industrial production", "manufacturing"],
  },
  {
    id: "UMCSENT",
    name: "University of Michigan: Consumer Sentiment",
    frequency: "monthly",
    periodKind: "month",
    unitKind: "index",
    unitLabel: "index 1966:Q1=100",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["consumer sentiment", "michigan sentiment", "umich"],
  },
  {
    id: "VIXCLS",
    name: "CBOE Volatility Index (VIX)",
    frequency: "daily",
    periodKind: "day",
    unitKind: "index",
    unitLabel: "index",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["vix", "volatility index"],
  },
  {
    id: "MORTGAGE30US",
    name: "30-Year Fixed Rate Mortgage Average in the United States",
    frequency: "weekly",
    periodKind: "week",
    unitKind: "percent",
    unitLabel: "percent",
    seasonalAdjustment: "not seasonally adjusted",
    aliases: ["mortgage rate", "30-year mortgage", "30y mortgage", "housing rates"],
  },
];

const BY_ID = new Map(CATALOG.map((item) => [item.id.toUpperCase(), item]));

function metaOf(item: CatalogSeries): SeriesMeta {
  return {
    key: item.id.toLowerCase(),
    name: item.name,
    shape: "series",
    frequency: item.frequency,
    seasonal_adjustment: item.seasonalAdjustment,
    unit: { kind: item.unitKind },
    as_published: {
      unit: item.unitLabel,
      frequency: item.frequency,
      seasonal_adjustment: item.seasonalAdjustment,
    },
  };
}

function adHocMeta(id: string): SeriesMeta {
  const upper = id.toUpperCase();
  return {
    key: upper.toLowerCase(),
    name: `FRED series ${upper}`,
    shape: "series",
    frequency: null,
    seasonal_adjustment: null,
    unit: { kind: "level" },
    as_published: { unit: "as published", frequency: null, seasonal_adjustment: null },
  };
}

export function fredProvider(options: { fetch?: typeof globalThis.fetch } = {}): DataProvider {
  const fetchImpl = options.fetch ?? fetch;
  const csvCache = new Map<string, string>();

  const loadCsv = async (seriesId: string, call?: Call): Promise<string> => {
    const upper = seriesId.toUpperCase();
    const cached = csvCache.get(upper);
    if (cached !== undefined) return cached;
    const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(upper)}`;
    const deadline = AbortSignal.timeout(REQUEST_MS.fred);
    const signal = call?.signal ? AbortSignal.any([call.signal, deadline]) : deadline;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: "text/csv, text/plain, */*" },
        signal,
      });
    } catch (cause) {
      const what =
        (cause as { name?: string })?.name === "AbortError" ? "the request was cancelled" : errorText(cause);
      throw new DataError("unavailable", `FRED could not be reached (${what})`, { source: NAME });
    }
    if (response.status === 404) {
      throw new DataError("no_data", `FRED has no series ${upper}`, { source: NAME, status: 404 });
    }
    if (response.status === 429) {
      throw new DataError("rate_limited", "FRED is limiting requests", { source: NAME, status: 429 });
    }
    if (!response.ok) {
      throw new DataError("unavailable", `FRED returned HTTP ${response.status} for ${upper}`, {
        source: NAME,
        status: response.status,
      });
    }
    const text = await response.text();
    if (!text || /^\s*<!doctype\s+html/i.test(text) || /^\s*<html/i.test(text)) {
      throw new DataError("no_data", `FRED has no CSV series ${upper}`, { source: NAME });
    }
    csvCache.set(upper, text);
    return text;
  };

  return {
    name: NAME,
    capabilities: {
      macroSeries: {
        search: async (query) => {
          const trimmed = query.trim();
          const upper = trimmed.toUpperCase();
          const lower = trimmed.toLowerCase();

          // Exact catalog ID match
          const direct = BY_ID.get(upper);
          if (direct) return [metaOf(direct)];

          // Score catalog entries by name/alias/ID token overlap
          const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
          const scored = CATALOG.map((item) => {
            const haystack = `${item.id} ${item.name} ${item.aliases.join(" ")}`.toLowerCase();
            let score = 0;
            if (item.name.toLowerCase() === lower) score += 100;
            if (item.aliases.some((a) => a.toLowerCase() === lower)) score += 90;
            if (haystack.includes(lower)) score += 40;
            for (const token of tokens) {
              if (haystack.includes(token)) score += 10;
            }
            return { item, score };
          })
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score);

          if (scored.length) {
            return scored.slice(0, 8).map((entry) => metaOf(entry.item));
          }

          // Direct uppercase FRED series ID fallback (e.g. M2SL, DGS1, WALCL)
          if (/^[A-Z][A-Z0-9_]{1,24}$/.test(trimmed)) {
            return [adHocMeta(trimmed)];
          }
          return [];
        },
        observations: async (key, { limit, end }, call) => {
          const id = key
            .replace(/^series:/i, "")
            .trim()
            .toUpperCase();
          if (!/^[A-Z][A-Z0-9_]{0,30}$/.test(id)) {
            throw new DataError("invalid", `FRED: invalid series id "${key}"`, { source: NAME });
          }
          const csv = await loadCsv(id, call);
          return parseFredCsv(csv, id, { limit, ...(end ? { end } : {}) });
        },
      },
    },
  };
}

function periodLabel(date: string, kind: "day" | "week" | "month" | "quarter"): string {
  if (kind === "month") return date.slice(0, 7);
  if (kind === "quarter") {
    const month = Number.parseInt(date.slice(5, 7), 10);
    const q = Math.floor((month - 1) / 3) + 1;
    return `${date.slice(0, 4)}-Q${q}`;
  }
  return date;
}

/**
 * Pure FRED CSV parser returning `SeriesObservations` (oldest first).
 * Exported for deterministic unit testing.
 */
export function parseFredCsv(
  csv: string,
  seriesId: string,
  query: { limit: number; end?: string },
): SeriesObservations {
  const upper = seriesId.toUpperCase();
  const catalog = BY_ID.get(upper);
  const meta = catalog ? metaOf(catalog) : adHocMeta(upper);
  const periodKind = catalog?.periodKind ?? "day";

  const rows: Array<{ date: string; value: number }> = [];
  const lines = csv.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    if (comma === -1) continue;
    const date = line.slice(0, comma).trim();
    const rawVal = line.slice(comma + 1).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!rawVal || rawVal === ".") continue;
    const num = Number(rawVal);
    if (!Number.isFinite(num)) continue;
    rows.push({ date, value: num });
  }

  rows.sort((a, b) => a.date.localeCompare(b.date));
  const filtered = query.end ? rows.filter((r) => r.date <= (query.end as string)) : rows;
  const startIdx = Math.max(0, filtered.length - query.limit);
  const slice = filtered.slice(startIdx);
  const earlier = startIdx > 0 ? filtered[startIdx - 1] : undefined;

  const observations: SeriesObservation[] = slice.map((row) => ({
    value: row.value,
    status: "final",
    known_from: row.date,
    period: {
      kind: periodKind,
      start: row.date,
      label: periodLabel(row.date, periodKind),
    },
  }));

  return {
    series: meta,
    coverage: {
      missing: [],
      continue_end: earlier ? earlier.date : null,
      complete_reason: null,
    },
    observations,
  };
}
