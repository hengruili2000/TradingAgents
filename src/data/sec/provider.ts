// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * SEC EDGAR as a keyless public US provider: financial statements (XBRL companyfacts) and SEC filings
 * (submissions list and HTML/iXBRL section text extraction). Uses a compliant User-Agent header,
 * bounded request timeouts, and polite rate limiting (<= 8 req/s).
 */

import { errorText } from "../../contracts/index.js";
import { REQUEST_MS } from "../../contracts/limits.js";
import {
  type Call,
  type DataProvider,
  FILING_SECTIONS,
  type FilingSectionName,
  type Instrument,
  type Statement,
} from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";

const NAME = "SEC EDGAR";
const DEFAULT_USER_AGENT = "TradingAgents-Orca/1.0 (research@tradingagents.org)";
const MIN_REQUEST_INTERVAL_MS = 130; // <= 8 req/s
const SECTION_PAGE_CHARS = 20_000;
const US_MICS = new Set(["XNAS", "XNYS", "ARCX", "BATS", "XASE"]);

type TickerEntry = { cik10: string; cikNum: string; ticker: string; title: string };

export type SecFact = {
  val?: number;
  start?: string;
  end?: string;
  accn?: string;
  fy?: number;
  fp?: string;
  form?: string;
  filed?: string;
  frame?: string;
};

export type SecCompanyFacts = {
  cik?: number | string;
  entityName?: string;
  facts?: Record<string, Record<string, { label?: string; units?: Record<string, SecFact[]> }>>;
};

type SecSubmissions = {
  cik?: string;
  name?: string;
  filings?: {
    recent?: {
      accessionNumber?: string[];
      filingDate?: string[];
      reportDate?: string[];
      acceptanceDateTime?: string[];
      form?: string[];
      primaryDocument?: string[];
    };
  };
};

type LineSpec = {
  line: string;
  tags: readonly string[];
  taxonomy?: "us-gaap" | "dei";
  preferredUnits?: readonly string[];
};

const INCOME_STATEMENT_LINES: readonly LineSpec[] = [
  {
    line: "Revenue",
    tags: [
      "RevenueFromContractWithCustomerExcludingAssessedTax",
      "Revenues",
      "SalesRevenueNet",
      "RevenueFromContractWithCustomerIncludingAssessedTax",
      "SalesRevenueGoodsNet",
    ],
  },
  {
    line: "Cost of Revenue",
    tags: ["CostOfGoodsAndServicesSold", "CostOfRevenue", "CostOfGoodsSold"],
  },
  { line: "Gross Profit", tags: ["GrossProfit"] },
  {
    line: "Research & Development",
    tags: ["ResearchAndDevelopmentExpense", "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost"],
  },
  {
    line: "Selling, General & Administrative",
    tags: ["SellingGeneralAndAdministrativeExpense", "GeneralAndAdministrativeExpense"],
  },
  { line: "Operating Income", tags: ["OperatingIncomeLoss"] },
  {
    line: "Interest Expense",
    tags: ["InterestExpense", "InterestExpenseDebt", "InterestAndDebtExpense"],
  },
  {
    line: "Pretax Income",
    tags: [
      "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
      "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments",
    ],
  },
  { line: "Income Tax", tags: ["IncomeTaxExpenseBenefit"] },
  {
    line: "Net Income",
    tags: ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"],
  },
  { line: "Basic EPS", tags: ["EarningsPerShareBasic"], preferredUnits: ["USD/shares"] },
  { line: "Diluted EPS", tags: ["EarningsPerShareDiluted"], preferredUnits: ["USD/shares"] },
  {
    line: "Diluted Shares",
    tags: ["WeightedAverageNumberOfDilutedSharesOutstanding"],
    preferredUnits: ["shares"],
  },
];

const BALANCE_SHEET_LINES: readonly LineSpec[] = [
  {
    line: "Cash & Equivalents",
    tags: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsAndShortTermInvestments"],
  },
  {
    line: "Short-Term Investments",
    tags: [
      "ShortTermInvestments",
      "MarketableSecuritiesCurrent",
      "AvailableForSaleSecuritiesDebtSecuritiesCurrent",
    ],
  },
  {
    line: "Accounts Receivable",
    tags: ["AccountsReceivableNetCurrent", "ReceivablesNetCurrent"],
  },
  { line: "Inventory", tags: ["InventoryNet", "InventoryFinishedGoods"] },
  { line: "Total Current Assets", tags: ["AssetsCurrent"] },
  { line: "PP&E Net", tags: ["PropertyPlantAndEquipmentNet"] },
  { line: "Goodwill", tags: ["Goodwill"] },
  { line: "Total Assets", tags: ["Assets"] },
  { line: "Accounts Payable", tags: ["AccountsPayableCurrent"] },
  {
    line: "Short-Term Debt",
    tags: ["ShortTermBorrowings", "LongTermDebtCurrent", "CommercialPaper", "DebtCurrent"],
  },
  { line: "Total Current Liabilities", tags: ["LiabilitiesCurrent"] },
  {
    line: "Long-Term Debt",
    tags: ["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations"],
  },
  { line: "Total Liabilities", tags: ["Liabilities"] },
  {
    line: "Total Stockholders' Equity",
    tags: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
  },
  {
    line: "Common Shares Outstanding",
    tags: ["CommonStockSharesOutstanding"],
    preferredUnits: ["shares"],
  },
];

/**
 * Cash flow statement lines: exact names for operating cash flow, capex, interest paid, and
 * share-based compensation match `src/tools/valuation.ts` (`LINES`) so `dcf` works seamlessly.
 */
const CASH_FLOW_LINES: readonly LineSpec[] = [
  {
    line: "Net Cash from Operating Activities",
    tags: [
      "NetCashProvidedByUsedInOperatingActivities",
      "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
    ],
  },
  {
    line: "Payments to Acquire PP&E",
    tags: [
      "PaymentsToAcquirePropertyPlantAndEquipment",
      "PaymentsToAcquireProductiveAssets",
      "PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets",
    ],
  },
  {
    line: "Interest Paid, Excluding Capitalized Interest, Operating Activities",
    tags: ["InterestPaidNet", "InterestPaid", "InterestPaidExcludingCapitalizedInterestOperatingActivities"],
  },
  {
    line: "Share-Based Compensation",
    tags: ["ShareBasedCompensation", "AllocatedShareBasedCompensationExpense"],
  },
  {
    line: "Depreciation & Amortization",
    tags: ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization", "Depreciation"],
  },
  {
    line: "Net Cash from Investing Activities",
    tags: [
      "NetCashProvidedByUsedInInvestingActivities",
      "NetCashProvidedByUsedInInvestingActivitiesContinuingOperations",
    ],
  },
  {
    line: "Net Cash from Financing Activities",
    tags: [
      "NetCashProvidedByUsedInFinancingActivities",
      "NetCashProvidedByUsedInFinancingActivitiesContinuingOperations",
    ],
  },
  {
    line: "Dividends Paid",
    tags: ["PaymentsOfDividends", "PaymentsOfDividendsCommonStock", "PaymentsOfOrdinaryDividends"],
  },
  {
    line: "Share Repurchases",
    tags: ["PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity"],
  },
  {
    line: "Proceeds from Issuance of Debt",
    tags: ["ProceedsFromIssuanceOfLongTermDebt", "ProceedsFromIssuanceOfDebt"],
  },
  {
    line: "Repayments of Debt",
    tags: ["RepaymentsOfLongTermDebt", "RepaymentsOfDebt"],
  },
];

const ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A"]);
const QUARTERLY_FORMS = new Set(["10-Q", "10-Q/A", "10-K", "10-K/A"]);

export function secProvider(
  options: { fetch?: typeof globalThis.fetch; userAgent?: string } = {},
): DataProvider {
  const fetchImpl = options.fetch ?? fetch;
  const userAgent = options.userAgent?.trim() || process.env.SEC_USER_AGENT?.trim() || DEFAULT_USER_AGENT;

  let gate = Promise.resolve();
  let lastRequestAt = 0;

  const throttled = async <T>(work: () => Promise<T>): Promise<T> => {
    const run = gate.then(async () => {
      const wait = MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastRequestAt = Date.now();
    });
    gate = run.catch(() => undefined);
    await run;
    return await work();
  };

  const fetchSec = async (url: string, accept: string, call?: Call): Promise<Response> =>
    await throttled(async () => {
      const deadline = AbortSignal.timeout(REQUEST_MS.sec);
      const signal = call?.signal ? AbortSignal.any([call.signal, deadline]) : deadline;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          headers: { "User-Agent": userAgent, Accept: accept },
          signal,
        });
      } catch (cause) {
        const what =
          (cause as { name?: string })?.name === "AbortError"
            ? "the request was cancelled"
            : errorText(cause);
        throw new DataError("unavailable", `SEC EDGAR could not be reached (${what})`, {
          source: NAME,
        });
      }
      if (response.status === 429) {
        throw new DataError("rate_limited", "SEC EDGAR is limiting requests", {
          source: NAME,
          status: 429,
        });
      }
      if (response.status === 404) {
        throw new DataError("no_data", `SEC EDGAR has no resource at ${url}`, {
          source: NAME,
          status: 404,
        });
      }
      if (!response.ok) {
        throw new DataError("unavailable", `SEC EDGAR returned HTTP ${response.status}`, {
          source: NAME,
          status: response.status,
        });
      }
      return response;
    });

  let tickerMapPromise: Promise<Map<string, TickerEntry>> | undefined;
  const factsCache = new Map<string, SecCompanyFacts>();
  const submissionsCache = new Map<string, SecSubmissions>();
  const filingTextCache = new Map<string, string>();

  const loadTickers = async (call?: Call): Promise<Map<string, TickerEntry>> => {
    if (!tickerMapPromise) {
      tickerMapPromise = (async () => {
        const res = await fetchSec(
          "https://www.sec.gov/files/company_tickers.json",
          "application/json",
          call,
        );
        const raw = (await res.json()) as Record<
          string,
          { cik_str?: number | string; ticker?: string; title?: string }
        >;
        const map = new Map<string, TickerEntry>();
        for (const item of Object.values(raw)) {
          if (!item?.ticker || item.cik_str === undefined) continue;
          const cikNum = String(item.cik_str).replace(/^0+/, "") || "0";
          const entry: TickerEntry = {
            cik10: cikNum.padStart(10, "0"),
            cikNum,
            ticker: item.ticker.toUpperCase(),
            title: item.title ?? item.ticker.toUpperCase(),
          };
          map.set(entry.ticker, entry);
        }
        return map;
      })().catch((err) => {
        tickerMapPromise = undefined;
        throw err;
      });
    }
    return await tickerMapPromise;
  };

  const resolveTicker = async (symbol: string, call?: Call): Promise<TickerEntry> => {
    const { kind, id } = parseInstrument(symbol);
    if (kind !== "security") {
      throw new DataError("unsupported", `SEC EDGAR serves US-listed securities only, not ${symbol}`, {
        source: NAME,
      });
    }
    const [mic, code] = id.includes(":") ? (id.split(":", 2) as [string, string]) : [undefined, id];
    if (mic && !US_MICS.has(mic.toUpperCase())) {
      throw new DataError("unsupported", `SEC EDGAR does not cover venue ${mic} for ${symbol}`, {
        source: NAME,
      });
    }
    const map = await loadTickers(call);
    const upper = code.toUpperCase();
    const entry =
      map.get(upper) ?? map.get(upper.replaceAll(".", "-")) ?? map.get(upper.replaceAll("-", "."));
    if (!entry) {
      throw new DataError("no_data", `SEC EDGAR has no CIK for ${symbol}`, { source: NAME });
    }
    return entry;
  };

  const loadCompanyFacts = async (entry: TickerEntry, call?: Call): Promise<SecCompanyFacts> => {
    const cached = factsCache.get(entry.cik10);
    if (cached) return cached;
    const res = await fetchSec(
      `https://data.sec.gov/api/xbrl/companyfacts/CIK${entry.cik10}.json`,
      "application/json",
      call,
    );
    const data = (await res.json()) as SecCompanyFacts;
    factsCache.set(entry.cik10, data);
    return data;
  };

  const loadSubmissions = async (entry: TickerEntry, call?: Call): Promise<SecSubmissions> => {
    const cached = submissionsCache.get(entry.cik10);
    if (cached) return cached;
    const res = await fetchSec(
      `https://data.sec.gov/submissions/CIK${entry.cik10}.json`,
      "application/json",
      call,
    );
    const data = (await res.json()) as SecSubmissions;
    submissionsCache.set(entry.cik10, data);
    return data;
  };

  return {
    name: NAME,
    capabilities: {
      statements: {
        statement: async (symbol, { statement, periodType, limit, after }, call) => {
          const entry = await resolveTicker(symbol, call);
          const facts = await loadCompanyFacts(entry, call);
          return extractStatementFromFacts(facts, {
            ticker: entry.ticker,
            title: entry.title,
            cik10: entry.cik10,
            statement,
            periodType,
            limit,
            ...(after ? { after } : {}),
          });
        },
      },
      filings: {
        list: async (symbol, { limit, forms, after }, call) => {
          const entry = await resolveTicker(symbol, call);
          const submissions = await loadSubmissions(entry, call);
          const recent = submissions.filings?.recent;
          const accessions = recent?.accessionNumber ?? [];
          const formFilter = forms?.length ? new Set(forms.map((f) => f.toUpperCase())) : undefined;
          const rows: Array<{
            form: string;
            accession: string;
            cik: string;
            predecessor: boolean;
            filed: string | null;
            accepted_at: string;
            report_date: string | null;
            url: string | null;
            sections: { section: string; state?: string | null }[];
          }> = [];
          for (let i = 0; i < accessions.length; i++) {
            const form = recent?.form?.[i] ?? "";
            if (formFilter && !formFilter.has(form.toUpperCase())) continue;
            const accession = accessions[i] as string;
            const primaryDoc = recent?.primaryDocument?.[i];
            const filed = recent?.filingDate?.[i] ?? null;
            const acceptedAt = recent?.acceptanceDateTime?.[i] || filed || "";
            const reportDate = recent?.reportDate?.[i] || null;
            const url = primaryDoc
              ? `https://www.sec.gov/Archives/edgar/data/${Number(entry.cikNum)}/${accession.replaceAll("-", "")}/${primaryDoc}`
              : null;
            const isPeriodic = /^(10-K|10-Q)(\/A)?$/i.test(form);
            rows.push({
              form,
              accession,
              cik: entry.cik10,
              predecessor: false,
              filed,
              accepted_at: acceptedAt,
              report_date: reportDate,
              url,
              sections: isPeriodic ? FILING_SECTIONS.map((section) => ({ section, state: "available" })) : [],
            });
          }
          const offset = after ? Math.max(0, Number.parseInt(after, 10) || 0) : 0;
          const page = rows.slice(offset, offset + limit);
          const nextCursor = offset + page.length < rows.length ? String(offset + page.length) : null;
          return {
            instrument: instrumentOf(entry),
            succession: {
              registrants: [{ cik: entry.cik10, complete: true, complete_reason: null }],
              stopsAt: [],
            },
            data: page,
            next_cursor: nextCursor,
          };
        },
        section: async ({ symbol, accession, section }, { after }, call) => {
          const entry = await resolveTicker(symbol, call);
          const submissions = await loadSubmissions(entry, call);
          const recent = submissions.filings?.recent;
          const accessions = recent?.accessionNumber ?? [];
          const idx = accessions.indexOf(accession);
          if (idx === -1) {
            throw new DataError(
              "no_data",
              `SEC EDGAR: filing ${accession} was not found in recent submissions for ${entry.ticker}`,
              { source: NAME },
            );
          }
          const form = recent?.form?.[idx] ?? "10-K";
          const filed = recent?.filingDate?.[idx] ?? "";
          const acceptedAt = recent?.acceptanceDateTime?.[idx] || filed;
          const primaryDoc = recent?.primaryDocument?.[idx];
          if (!primaryDoc) {
            throw new DataError("no_data", `SEC EDGAR: filing ${accession} has no primary document`, {
              source: NAME,
            });
          }
          const cacheKey = `${entry.cik10}:${accession}`;
          let rawHtml = filingTextCache.get(cacheKey);
          if (rawHtml === undefined) {
            const url = `https://www.sec.gov/Archives/edgar/data/${Number(entry.cikNum)}/${accession.replaceAll("-", "")}/${primaryDoc}`;
            const res = await fetchSec(url, "text/html, text/plain, */*", call);
            rawHtml = await res.text();
            filingTextCache.set(cacheKey, rawHtml);
          }
          const extracted = extractFilingSection(rawHtml, form, section);
          if (!extracted) {
            return {
              form,
              accession,
              accepted_at: acceptedAt,
              section,
              state: "not_found",
              field_states: {
                content: {
                  reason: `section ${section} heading could not be isolated in ${form} ${accession}`,
                },
              },
              content: null,
              chars: 0,
              next_cursor: null,
            };
          }
          const offset = after ? Math.max(0, Number.parseInt(after, 10) || 0) : 0;
          const slice = extracted.slice(offset, offset + SECTION_PAGE_CHARS);
          const nextCursor =
            offset + SECTION_PAGE_CHARS < extracted.length ? String(offset + SECTION_PAGE_CHARS) : null;
          return {
            form,
            accession,
            accepted_at: acceptedAt,
            section,
            state: "available",
            field_states: null,
            content: slice,
            chars: extracted.length,
            next_cursor: nextCursor,
          };
        },
      },
    },
  };
}

function instrumentOf(entry: TickerEntry): Instrument {
  return {
    key: entry.ticker,
    name: entry.title,
    currency: "USD",
    venue: "SEC EDGAR",
    classification: { instrument_type: "stock" },
  };
}

function durationDays(start: string, end: string): number {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return Number.NaN;
  return Math.round((e - s) / 86_400_000);
}

/**
 * Pure XBRL statement extractor from SEC `companyfacts` JSON.
 * Exported for deterministic unit testing.
 */
export function extractStatementFromFacts(
  factsJson: SecCompanyFacts,
  query: {
    ticker: string;
    title: string;
    cik10: string;
    statement: "income_statement" | "balance_sheet" | "cash_flow";
    periodType: "quarterly" | "annual";
    limit: number;
    after?: string;
  },
): Statement {
  const { ticker, title, cik10, statement, periodType, limit, after } = query;
  const specs =
    statement === "income_statement"
      ? INCOME_STATEMENT_LINES
      : statement === "balance_sheet"
        ? BALANCE_SHEET_LINES
        : CASH_FLOW_LINES;
  const isBalanceSheet = statement === "balance_sheet";
  const allowedForms = periodType === "annual" ? ANNUAL_FORMS : QUARTERLY_FORMS;

  type Candidate = {
    value: number;
    unit: string;
    periodStart: string | null;
    accn: string;
    form: string;
    filed: string;
    tagRank: number;
  };

  // Map period_end -> (lineName -> best Candidate)
  const byPeriod = new Map<string, Map<string, Candidate>>();

  const factsRoot = factsJson.facts ?? {};

  for (const spec of specs) {
    const taxonomy = factsRoot[spec.taxonomy ?? "us-gaap"] ?? {};
    for (let tagRank = 0; tagRank < spec.tags.length; tagRank++) {
      const tag = spec.tags[tagRank] as string;
      const concept = taxonomy[tag];
      if (!concept?.units) continue;
      const unitEntries = selectUnitEntries(concept.units, spec.preferredUnits);
      if (!unitEntries) continue;
      const [unitName, entries] = unitEntries;
      for (const fact of entries) {
        if (typeof fact.val !== "number" || !Number.isFinite(fact.val)) continue;
        if (!fact.end || !fact.form || !fact.accn) continue;
        const form = fact.form.toUpperCase();
        if (!allowedForms.has(form)) continue;

        if (isBalanceSheet) {
          // Balance sheet items are point-in-time instants (no start date).
          if (fact.start) continue;
          if (periodType === "annual" && fact.fp && fact.fp !== "FY") continue;
        } else {
          // Flow items require start & end; filter duration to distinguish annual vs single-quarter.
          if (!fact.start) continue;
          const days = durationDays(fact.start, fact.end);
          if (periodType === "annual") {
            if (days < 330 || days > 385) continue;
          } else {
            if (days < 75 || days > 105) continue;
          }
        }

        const periodEnd = fact.end;
        let lineMap = byPeriod.get(periodEnd);
        if (!lineMap) {
          lineMap = new Map();
          byPeriod.set(periodEnd, lineMap);
        }
        const existing = lineMap.get(spec.line);
        const filed = fact.filed ?? "";
        const next: Candidate = {
          value: fact.val,
          unit: unitName,
          periodStart: fact.start ?? null,
          accn: fact.accn,
          form,
          filed,
          tagRank,
        };
        if (!existing) {
          lineMap.set(spec.line, next);
        } else if (next.tagRank < existing.tagRank) {
          lineMap.set(spec.line, next);
        } else if (next.tagRank === existing.tagRank && next.filed > existing.filed) {
          lineMap.set(spec.line, next);
        }
      }
    }
  }

  // Keep periods with at least 2 mapped lines (or 1 if total periods are very sparse) to filter stray dates.
  const allPeriodEnds = [...byPeriod.entries()]
    .filter(([, map]) => map.size >= 2 || byPeriod.size <= 3)
    .map(([end]) => end)
    .sort((a, b) => b.localeCompare(a));

  const filtered = after ? allPeriodEnds.filter((end) => end < after) : allPeriodEnds;
  const chosen = filtered.slice(0, limit);
  const nextCursor = filtered.length > limit ? (chosen.at(-1) ?? null) : null;

  const periods = chosen.map((periodEnd) => {
    const lineMap = byPeriod.get(periodEnd) as Map<string, Candidate>;
    const lines = specs.flatMap((spec) => {
      const hit = lineMap.get(spec.line);
      if (!hit) return [];
      return [
        {
          line: spec.line,
          value: hit.value,
          unit: hit.unit,
          period_start: hit.periodStart,
          sources: [
            {
              accession: hit.accn,
              form: hit.form,
              accepted_at: hit.filed,
              cik: cik10,
              predecessor: false,
            },
          ],
        },
      ];
    });
    return { period_end: periodEnd, lines };
  });

  return {
    instrument: {
      key: ticker,
      name: title,
      currency: "USD",
      venue: "SEC EDGAR",
      classification: { instrument_type: "stock" },
    },
    periods,
    succession: {
      registrants: [{ cik: cik10, complete: true, complete_reason: null }],
      stopsAt: [],
    },
    next_cursor: nextCursor,
  };
}

function selectUnitEntries(
  units: Record<string, SecFact[]>,
  preferred?: readonly string[],
): [string, SecFact[]] | undefined {
  const keys = Object.keys(units);
  if (!keys.length) return undefined;
  const order = preferred?.length ? [...preferred, "USD", "shares", "USD/shares"] : ["USD"];
  for (const name of order) {
    const list = units[name];
    if (list?.length) return [name, list];
  }
  const first = keys[0] as string;
  return [first, units[first] as SecFact[]];
}

/** Strip HTML/iXBRL markup into clean readable paragraphs. */
export function stripFilingHtml(raw: string): string {
  let text = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<ix:header\b[^>]*>[\s\S]*?<\/ix:header>/gi, " ")
    .replace(/<ix:hidden\b[^>]*>[\s\S]*?<\/ix:hidden>/gi, " ")
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6]|table|section|article|blockquote)>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, " ");

  text = decodeEntities(text);

  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeEntities(input: string): string {
  const named: Record<string, string> = {
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    rsquo: "'",
    lsquo: "'",
    rdquo: '"',
    ldquo: '"',
    mdash: "—",
    ndash: "–",
    bull: "•",
  };
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body: string) => {
    const lower = body.toLowerCase();
    if (lower in named) return named[lower] as string;
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

type SectionPattern = { start: RegExp; end: RegExp };

const TEN_K_PATTERNS: Record<FilingSectionName, SectionPattern> = {
  business: {
    start: /(?:^|\n)\s*item\s+1\b\.?\s*(?:[-—:\s]*business)?/gi,
    end: /(?:^|\n)\s*item\s+(?:1a|1b|1c|2)\b\.?/gi,
  },
  risk_factors: {
    start: /(?:^|\n)\s*item\s+1a\b\.?\s*(?:[-—:\s]*risk\s+factors)?/gi,
    end: /(?:^|\n)\s*item\s+(?:1b|1c|2)\b\.?/gi,
  },
  mdna: {
    start: /(?:^|\n)\s*item\s+7\b\.?\s*(?:[-—:\s]*management)/gi,
    end: /(?:^|\n)\s*item\s+(?:7a|8)\b\.?/gi,
  },
  market_risk: {
    start: /(?:^|\n)\s*item\s+7a\b\.?\s*(?:[-—:\s]*quantitative)?/gi,
    end: /(?:^|\n)\s*item\s+8\b\.?/gi,
  },
  financial_statements: {
    start: /(?:^|\n)\s*item\s+8\b\.?\s*(?:[-—:\s]*financial\s+statements)?/gi,
    end: /(?:^|\n)\s*item\s+(?:9|9a|9b)\b\.?/gi,
  },
};

const TEN_Q_PATTERNS: Record<FilingSectionName, SectionPattern> = {
  financial_statements: {
    start: /(?:^|\n)\s*item\s+1\b\.?\s*(?:[-—:\s]*financial\s+statements)?/gi,
    end: /(?:^|\n)\s*item\s+2\b\.?/gi,
  },
  mdna: {
    start: /(?:^|\n)\s*item\s+2\b\.?\s*(?:[-—:\s]*management)/gi,
    end: /(?:^|\n)\s*item\s+(?:3|4)\b\.?/gi,
  },
  market_risk: {
    start: /(?:^|\n)\s*item\s+3\b\.?\s*(?:[-—:\s]*quantitative)?/gi,
    end: /(?:^|\n)\s*item\s+4\b\.?/gi,
  },
  risk_factors: {
    start: /(?:^|\n)\s*item\s+1a\b\.?\s*(?:[-—:\s]*risk\s+factors)?/gi,
    end: /(?:^|\n)\s*item\s+(?:2|3|4|5|6)\b\.?/gi,
  },
  business: {
    start: /(?:^|\n)\s*item\s+1\b\.?\s*(?:[-—:\s]*business)/gi,
    end: /(?:^|\n)\s*item\s+(?:1a|2)\b\.?/gi,
  },
};

/**
 * Pure SEC filing section extractor: strips HTML/iXBRL and isolates the requested Item section,
 * skipping short Table of Contents entries by selecting the longest valid span.
 */
export function extractFilingSection(
  rawHtmlOrText: string,
  form: string,
  section: FilingSectionName,
): string | null {
  const plain = stripFilingHtml(rawHtmlOrText);
  if (!plain) return null;

  const is10Q = /^10-Q/i.test(form);
  const pattern = is10Q ? TEN_Q_PATTERNS[section] : TEN_K_PATTERNS[section];
  const starts = [...plain.matchAll(new RegExp(pattern.start.source, "gi"))];
  if (!starts.length) return null;

  let best = "";
  for (const match of starts) {
    const startIdx = match.index ?? 0;
    const rest = plain.slice(startIdx + match[0].length);
    const endRegex = new RegExp(pattern.end.source, "gi");
    const endMatch = endRegex.exec(rest);
    const candidate = (
      endMatch ? plain.slice(startIdx, startIdx + match[0].length + endMatch.index) : plain.slice(startIdx)
    ).trim();
    if (candidate.length > best.length) {
      best = candidate;
    }
  }

  return best.length >= 120 ? best : null;
}
