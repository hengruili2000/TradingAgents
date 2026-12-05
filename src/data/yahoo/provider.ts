// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Yahoo as a keyless provider: quotes, daily price history, company profiles/estimates/calendar,
 * insider & institutional ownership, corporate actions (splits & dividends), news, instrument search,
 * technical indicators, and curated market views via `yahoo-finance2`.
 *
 * Listings: a bare ticker is a US listing (share classes spelled the Yahoo way, BRK.B as BRK-B);
 * MIC:SYMBOL maps through a small table, and the listing Yahoo resolves must be on that venue, or
 * Yahoo is said not to cover it. Prices are adjusted for splits and dividends by Yahoo's adjusted
 * close; a bar without one is left out, never shown unadjusted. An unfinished session is never
 * returned, and a session is final once a later one has a bar.
 */

import YahooFinance from "yahoo-finance2";
import { addDays, errorText } from "../../contracts/index.js";
import { CALLS, REQUEST_MS } from "../../contracts/limits.js";
import type {
  Call,
  Capability,
  DailyBar,
  DailyBars,
  DataProvider,
  Instrument,
  InstrumentMatch,
  Quote,
} from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";
import { buildYahooMarketView, type RawMarketQuote } from "./markets.js";
import { computeTechnicals } from "./technicals.js";

const NAME = "Yahoo";
const MAX_CACHED_ARTICLES = 500;

/** The venues of US listings, as Yahoo names them. */
const US = ["NMS", "NGM", "NCM", "NAS", "NYQ", "PCX", "BTS", "ASE"];

/** MIC -> how Yahoo spells a symbol there, and the venues it reports for it. */
const VENUES: Record<string, { spell: (symbol: string) => string; venues: readonly string[] }> = {
  XNAS: { spell: us, venues: ["NMS", "NGM", "NCM", "NAS"] },
  XNYS: { spell: us, venues: ["NYQ"] },
  ARCX: { spell: us, venues: ["PCX"] },
  BATS: { spell: us, venues: ["BTS"] },
  XASE: { spell: us, venues: ["ASE"] },
  // Hong Kong codes are four digits, with their leading zeros.
  XHKG: { spell: (s) => `${/^\d+$/.test(s) ? s.padStart(4, "0") : s}.HK`, venues: ["HKG"] },
  XLON: { spell: (s) => `${s.replaceAll(".", "-")}.L`, venues: ["LSE"] },
  XTKS: { spell: (s) => `${s}.T`, venues: ["JPX"] },
  XTSE: { spell: (s) => `${s.replaceAll(".", "-")}.TO`, venues: ["TOR"] },
  XNSE: { spell: (s) => `${s}.NS`, venues: ["NSI"] },
  XBOM: { spell: (s) => `${s}.BO`, venues: ["BSE"] },
  XETR: { spell: (s) => `${s}.DE`, venues: ["GER"] },
  XPAR: { spell: (s) => `${s}.PA`, venues: ["PAR"] },
  XASX: { spell: (s) => `${s}.AX`, venues: ["ASX"] },
};

function us(symbol: string): string {
  return symbol.replaceAll(".", "-");
}

/** The calls of yahoo-finance2 this provider uses, in the shapes it reads. */
export type YahooClient = {
  quote(symbol: string, options?: unknown, module?: { fetchOptions?: RequestInit }): Promise<YahooQuote>;
  chart(
    symbol: string,
    options: { period1: string; period2: string; interval: "1d"; events?: string },
    module?: { fetchOptions?: RequestInit },
  ): Promise<YahooChart>;
  quoteSummary?(
    symbol: string,
    options: { modules: string[] },
    module?: { fetchOptions?: RequestInit },
  ): Promise<YahooQuoteSummary>;
  search?(
    query: string,
    options?: { quotesCount?: number; newsCount?: number },
    module?: { fetchOptions?: RequestInit },
  ): Promise<YahooSearchResult>;
};

type YahooQuote = RawMarketQuote & {
  exchange?: string;
  fullExchangeName?: string;
  regularMarketPreviousClose?: number;
  regularMarketOpen?: number;
  regularMarketDayHigh?: number;
  regularMarketDayLow?: number;
  fiftyTwoWeekLow?: number;
  fiftyTwoWeekHigh?: number;
  marketCap?: number;
};

type YahooChartEventDiv = { amount?: number; date?: Date | number };
type YahooChartEventSplit = { date?: Date | number; numerator?: number; denominator?: number };

type YahooChart = {
  meta: {
    symbol: string;
    currency?: string | null;
    exchangeName?: string;
    fullExchangeName?: string;
    longName?: string;
    shortName?: string;
    exchangeTimezoneName?: string;
    firstTradeDate?: Date | null;
    currentTradingPeriod?: { regular?: { start?: Date; end?: Date } };
  };
  quotes: {
    date: Date;
    open?: number | null;
    high?: number | null;
    low?: number | null;
    close?: number | null;
    volume?: number | null;
    adjclose?: number | null;
  }[];
  events?: {
    dividends?: YahooChartEventDiv[] | Record<string, YahooChartEventDiv>;
    splits?: YahooChartEventSplit[] | Record<string, YahooChartEventSplit>;
  };
};

type YahooQuoteSummary = {
  assetProfile?: {
    sector?: string;
    industry?: string;
    country?: string;
    fullTimeEmployees?: number;
    website?: string;
    longBusinessSummary?: string;
  };
  summaryDetail?: {
    currency?: string;
    marketCap?: number;
    trailingPE?: number;
    forwardPE?: number;
    priceToSalesTrailing12Months?: number;
    dividendRate?: number;
    dividendYield?: number;
    trailingAnnualDividendYield?: number;
    payoutRatio?: number;
    beta?: number;
    exDividendDate?: Date;
  };
  defaultKeyStatistics?: {
    enterpriseValue?: number;
    forwardPE?: number;
    pegRatio?: number;
    priceToBook?: number;
    beta?: number;
    sharesOutstanding?: number;
    floatShares?: number;
    sharesShort?: number;
    shortRatio?: number;
    shortPercentOfFloat?: number;
    heldPercentInstitutions?: number;
    heldPercentInsiders?: number;
    beta3Year?: number;
    fiveYearAverageReturn?: number;
    yield?: number;
    navPrice?: number;
  };
  financialData?: {
    financialCurrency?: string;
    currentPrice?: number;
    profitMargins?: number;
    operatingMargins?: number;
    returnOnAssets?: number;
    returnOnEquity?: number;
    revenueGrowth?: number;
    earningsGrowth?: number;
    totalCash?: number;
    totalDebt?: number;
    debtToEquity?: number;
    currentRatio?: number;
    quickRatio?: number;
    recommendationKey?: string;
    recommendationMean?: number;
    numberOfAnalystOpinions?: number;
    targetLowPrice?: number;
    targetMeanPrice?: number;
    targetMedianPrice?: number;
    targetHighPrice?: number;
  };
  price?: {
    symbol?: string;
    longName?: string;
    shortName?: string;
    exchange?: string;
    exchangeName?: string;
    currency?: string;
    marketCap?: number;
    regularMarketPrice?: number;
    regularMarketTime?: Date;
  };
  recommendationTrend?: {
    trend?: Array<{
      period?: string;
      strongBuy?: number;
      buy?: number;
      hold?: number;
      sell?: number;
      strongSell?: number;
    }>;
  };
  earningsTrend?: {
    trend?: Array<{
      period?: string;
      endDate?: Date;
      growth?: number;
      earningsEstimate?: {
        avg?: number;
        low?: number;
        high?: number;
        numberOfAnalysts?: number;
        yearAgoEps?: number;
        growth?: number;
      };
      revenueEstimate?: {
        avg?: number;
        low?: number;
        high?: number;
        numberOfAnalysts?: number;
        yearAgoRevenue?: number;
        growth?: number;
      };
    }>;
  };
  calendarEvents?: {
    earnings?: {
      earningsDate?: Date[];
      earningsAverage?: number;
      earningsLow?: number;
      earningsHigh?: number;
      revenueAverage?: number;
      revenueLow?: number;
      revenueHigh?: number;
    };
    exDividendDate?: Date;
    dividendDate?: Date;
  };
  insiderTransactions?: {
    transactions?: Array<{
      shares?: number;
      value?: number;
      filerName?: string;
      filerRelation?: string;
      transactionText?: string;
      startDate?: Date;
      ownership?: string;
    }>;
  };
  institutionOwnership?: {
    ownershipList?: Array<{
      reportDate?: Date;
      organization?: string;
      pctHeld?: number;
      position?: number;
      value?: number;
    }>;
  };
};

type YahooSearchResult = {
  quotes?: Array<{
    symbol?: string;
    shortname?: string;
    longname?: string;
    quoteType?: string;
    exchange?: string;
    isYahooFinance?: boolean;
  }>;
  news?: Array<{
    uuid?: string;
    title?: string;
    publisher?: string;
    link?: string;
    providerPublishTime?: Date | number;
    relatedTickers?: string[];
    type?: string;
  }>;
};

type CachedArticle = {
  id: string;
  title: string | null;
  publisher: string | null;
  url: string | null;
  published_at: string | null;
  time_kind: string | null;
  available_at: string | null;
  instruments: string[];
  summary: string | null;
};

export function yahooProvider(
  options: { client?: YahooClient; fetch?: typeof globalThis.fetch; now?: () => Date } = {},
) {
  const client = options.client ?? defaultClient(options.fetch);
  const now = options.now ?? (() => new Date());
  const articleCache = new Map<string, CachedArticle>();

  const cacheArticle = (article: CachedArticle) => {
    if (articleCache.size >= MAX_CACHED_ARTICLES) {
      const oldest = articleCache.keys().next().value;
      if (oldest !== undefined) articleCache.delete(oldest);
    }
    articleCache.set(article.id, article);
  };

  const daily = async (symbol: string, window: { from: string; to: string }, signal?: AbortSignal) => {
    const listing = listingOf(symbol);
    // A week past `to` shows whether its last session is final (a later one exists).
    const answer = await called(() =>
      client.chart(
        listing.yahoo,
        { period1: window.from, period2: addDays(window.to, 8), interval: "1d" },
        { fetchOptions: signal ? { signal } : {} },
      ),
    );
    if (!listing.venues.includes(answer.meta.exchangeName ?? ""))
      throw elsewhere(symbol, answer.meta.fullExchangeName);
    return bars(answer, window, now());
  };

  const single = async (symbol: string, call?: Call): Promise<Quote> => {
    const listing = listingOf(symbol);
    const answer = await called(() =>
      client.quote(listing.yahoo, {}, { fetchOptions: call?.signal ? { signal: call.signal } : {} }),
    );
    // An empty answer is how Yahoo says it has no such listing.
    if (!answer) throw new DataError("no_data", `Yahoo has no quote for ${symbol}`, { source: NAME });
    if (!listing.venues.includes(answer.exchange ?? "")) throw elsewhere(symbol, answer.fullExchangeName);
    return quote(answer);
  };

  const fetchSummary = async (symbol: string, modules: string[], call?: Call): Promise<YahooQuoteSummary> => {
    if (!client.quoteSummary) {
      throw new DataError("unsupported", "Yahoo quoteSummary is not available on this client", {
        source: NAME,
      });
    }
    const listing = listingOf(symbol);
    const answer = await called(
      () =>
        client.quoteSummary?.(
          listing.yahoo,
          { modules },
          { fetchOptions: call?.signal ? { signal: call.signal } : {} },
        ) as Promise<YahooQuoteSummary>,
    );
    if (!answer) throw new DataError("no_data", `Yahoo has no summary for ${symbol}`, { source: NAME });
    if (answer.price?.exchange && !listing.venues.includes(answer.price.exchange)) {
      throw elsewhere(symbol, answer.price.exchangeName);
    }
    return answer;
  };

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: single,
        // One by one: a listing that has no quote is said, and the rest stand.
        many: async (keys, call?) => {
          const answers = await Promise.allSettled(keys.map((key) => single(key, call)));
          // None answered: the source's own failure is the answer, as for one quote.
          const first = answers[0];
          if (first?.status === "rejected" && answers.every((answer) => answer.status === "rejected")) {
            throw first.reason;
          }
          return {
            quotes: answers.flatMap((answer, i) =>
              answer.status === "fulfilled" ? [{ instrument: keys[i] as string, quote: answer.value }] : [],
            ),
            errors: answers.flatMap((answer, i) =>
              answer.status === "rejected"
                ? [
                    {
                      instrument: keys[i] as string,
                      message: errorText(answer.reason),
                      ...(answer.reason instanceof DataError ? { kind: answer.reason.kind } : {}),
                    },
                  ]
                : [],
            ),
          };
        },
      },
      priceHistory: {
        daily: (symbol, window, call?) => daily(symbol, window, call?.signal),
        // Both listings from Yahoo, or neither.
        dailyPair: async ([first, second], window, call?) => [
          await daily(first, window, call?.signal),
          await daily(second, window, call?.signal),
        ],
      },
      profiles: {
        profile: async (symbol, call?) => {
          const summary = await fetchSummary(
            symbol,
            ["assetProfile", "summaryDetail", "defaultKeyStatistics", "financialData", "price"],
            call,
          );
          const ap = summary.assetProfile;
          const sd = summary.summaryDetail;
          const ks = summary.defaultKeyStatistics;
          const fd = summary.financialData;
          const pr = summary.price;
          const instrument = instrumentOf({
            symbol: pr?.symbol ?? symbol.toUpperCase(),
            longName: pr?.longName,
            shortName: pr?.shortName,
            fullExchangeName: pr?.exchangeName,
            currency: pr?.currency ?? sd?.currency ?? null,
          });
          const price = fin(pr?.regularMarketPrice) ?? fin(fd?.currentPrice);
          const divRate = fin(sd?.dividendRate);
          const divYield =
            divRate !== null && price !== null && price > 0
              ? divRate / price
              : normalizeFraction(fin(sd?.dividendYield) ?? fin(sd?.trailingAnnualDividendYield));
          return {
            instrument,
            dataset_status: { refreshed_at: now().toISOString() },
            sector: ap?.sector ?? null,
            industry: ap?.industry ?? null,
            country: ap?.country ?? null,
            financial_currency: fd?.financialCurrency ?? instrument.currency ?? null,
            market_cap: fin(pr?.marketCap) ?? fin(sd?.marketCap),
            market_cap_basis: "market",
            market_cap_price_date: pr?.regularMarketTime
              ? pr.regularMarketTime.toISOString().slice(0, 10)
              : null,
            enterprise_value: fin(ks?.enterpriseValue),
            pe_ratio: fin(sd?.trailingPE),
            forward_pe: fin(sd?.forwardPE) ?? fin(ks?.forwardPE),
            peg_ratio: fin(ks?.pegRatio),
            price_to_book: fin(ks?.priceToBook),
            price_to_sales: fin(sd?.priceToSalesTrailing12Months),
            profit_margin: fin(fd?.profitMargins),
            operating_margin: fin(fd?.operatingMargins),
            return_on_assets: fin(fd?.returnOnAssets),
            return_on_equity: fin(fd?.returnOnEquity),
            revenue_growth: fin(fd?.revenueGrowth),
            earnings_growth: fin(fd?.earningsGrowth),
            total_cash: fin(fd?.totalCash),
            total_debt: fin(fd?.totalDebt),
            debt_to_equity: fin(fd?.debtToEquity),
            current_ratio: fin(fd?.currentRatio),
            quick_ratio: fin(fd?.quickRatio),
            dividend_rate: divRate,
            dividend_yield: divYield,
            payout_ratio: fin(sd?.payoutRatio),
            beta: fin(ks?.beta) ?? fin(sd?.beta),
            shares_outstanding: fin(ks?.sharesOutstanding),
            float_shares: fin(ks?.floatShares),
            employees: fin(ap?.fullTimeEmployees),
            website: ap?.website ?? null,
            description: ap?.longBusinessSummary ?? null,
            shares_short: fin(ks?.sharesShort),
            days_to_cover: fin(ks?.shortRatio),
            short_interest_of_float: fin(ks?.shortPercentOfFloat),
            institutional_ownership: fin(ks?.heldPercentInstitutions),
            insider_ownership: fin(ks?.heldPercentInsiders),
            fund_yield: fin(ks?.yield),
            nav_price: fin(ks?.navPrice),
            five_year_avg_return: fin(ks?.fiveYearAverageReturn),
            beta_3y: fin(ks?.beta3Year),
          };
        },
        analyst: async (symbol, call?) => {
          const summary = await fetchSummary(
            symbol,
            ["financialData", "recommendationTrend", "earningsTrend", "price"],
            call,
          );
          const fd = summary.financialData;
          const recs = (summary.recommendationTrend?.trend ?? []).map((t) => ({
            period: t.period ?? null,
            strong_buy: t.strongBuy ?? 0,
            buy: t.buy ?? 0,
            hold: t.hold ?? 0,
            sell: t.sell ?? 0,
            strong_sell: t.strongSell ?? 0,
          }));
          const estimates = (summary.earningsTrend?.trend ?? []).map((t) => ({
            period: t.period ?? null,
            end_date: t.endDate ? toIsoDate(t.endDate) : null,
            eps_estimate: fin(t.earningsEstimate?.avg),
            eps_low: fin(t.earningsEstimate?.low),
            eps_high: fin(t.earningsEstimate?.high),
            eps_analysts: fin(t.earningsEstimate?.numberOfAnalysts),
            revenue_estimate: fin(t.revenueEstimate?.avg),
            revenue_low: fin(t.revenueEstimate?.low),
            revenue_high: fin(t.revenueEstimate?.high),
            revenue_analysts: fin(t.revenueEstimate?.numberOfAnalysts),
            growth: fin(t.growth),
          }));
          return {
            recommendation: fd?.recommendationKey ?? null,
            recommendation_mean: fin(fd?.recommendationMean),
            number_of_analyst_opinions: fin(fd?.numberOfAnalystOpinions),
            current_price: fin(fd?.currentPrice),
            target_low_price: fin(fd?.targetLowPrice),
            target_mean_price: fin(fd?.targetMeanPrice),
            target_median_price: fin(fd?.targetMedianPrice),
            target_high_price: fin(fd?.targetHighPrice),
            recommendation_trend: recs,
            earnings_estimates: estimates,
            refreshed_at: now().toISOString(),
          };
        },
        calendar: async (symbol, call?) => {
          const summary = await fetchSummary(symbol, ["calendarEvents", "summaryDetail", "price"], call);
          const ce = summary.calendarEvents;
          const sd = summary.summaryDetail;
          const nextDate = ce?.earnings?.earningsDate?.[0];
          const earnings = nextDate
            ? {
                earnings_date: toIsoDate(nextDate),
                eps_estimate: fin(ce?.earnings?.earningsAverage),
                eps_low: fin(ce?.earnings?.earningsLow),
                eps_high: fin(ce?.earnings?.earningsHigh),
                revenue_estimate: fin(ce?.earnings?.revenueAverage),
                revenue_low: fin(ce?.earnings?.revenueLow),
                revenue_high: fin(ce?.earnings?.revenueHigh),
              }
            : "no next date announced yet";
          const exDiv = ce?.exDividendDate ?? sd?.exDividendDate;
          const dividend =
            exDiv || ce?.dividendDate || fin(sd?.dividendRate) !== null
              ? {
                  ex_dividend_date: exDiv ? toIsoDate(exDiv) : null,
                  dividend_date: ce?.dividendDate ? toIsoDate(ce.dividendDate) : null,
                  dividend_rate: fin(sd?.dividendRate),
                  dividend_yield: normalizeFraction(fin(sd?.dividendYield)),
                }
              : null;
          return {
            earnings,
            dividend,
            refreshed_at: now().toISOString(),
          };
        },
      },
      ownership: {
        transactions: async (symbol, { limit, start, end, codes, after }, call?) => {
          const summary = await fetchSummary(symbol, ["insiderTransactions", "price"], call);
          const raw = summary.insiderTransactions?.transactions ?? [];
          const codeFilter = codes?.length ? new Set(codes.map((c) => c.toUpperCase())) : undefined;
          const filings: Record<
            string,
            {
              form: string;
              accepted_at: string | null;
              owners: { name: string | null; officer_title: string | null }[];
            }
          > = {};
          const mapped = raw
            .map((tx, idx) => {
              const date = tx.startDate ? toIsoDate(tx.startDate) : null;
              const { code, ad } = parseInsiderAction(tx.transactionText);
              const shares = fin(tx.shares);
              const value = fin(tx.value);
              const price =
                shares !== null && shares > 0 && value !== null && value > 0
                  ? Number((value / shares).toFixed(4))
                  : null;
              const accession = `yahoo-insider-${idx + 1}`;
              return {
                accession,
                transaction_date: date,
                code,
                shares,
                security_title: "Common Stock",
                derivative: false,
                conversion_or_exercise_price: null,
                underlying_shares: null,
                underlying_title: null,
                price,
                acquired_disposed: ad,
                owned_following: null,
                filerName: tx.filerName ?? null,
                filerRelation: tx.filerRelation ?? null,
              };
            })
            .filter((row) => {
              if (start && row.transaction_date && row.transaction_date < start) return false;
              if (end && row.transaction_date && row.transaction_date > end) return false;
              if (codeFilter && (!row.code || !codeFilter.has(row.code))) return false;
              return true;
            })
            .sort((a, b) => (b.transaction_date ?? "").localeCompare(a.transaction_date ?? ""));

          const offset = after ? Math.max(0, Number.parseInt(after, 10) || 0) : 0;
          const page = mapped.slice(offset, offset + limit);
          for (const row of page) {
            filings[row.accession] = {
              form: "Form 4 (Yahoo)",
              accepted_at: row.transaction_date,
              owners: [{ name: row.filerName, officer_title: row.filerRelation }],
            };
          }
          const dates = mapped
            .map((r) => r.transaction_date)
            .filter((d): d is string => Boolean(d))
            .sort();
          return {
            instrument: instrumentOf({
              symbol: summary.price?.symbol ?? symbol.toUpperCase(),
              longName: summary.price?.longName,
              shortName: summary.price?.shortName,
              fullExchangeName: summary.price?.exchangeName,
              currency: summary.price?.currency ?? null,
            }),
            filings,
            coverage: {
              from: dates[0] ?? null,
              through: dates.at(-1) ?? null,
              complete: false,
            },
            data: page.map(({ filerName: _n, filerRelation: _r, ...rest }) => rest),
            next_cursor: offset + page.length < mapped.length ? String(offset + page.length) : null,
          };
        },
        holders: async (symbol, { limit, quarter, after }, call?) => {
          const summary = await fetchSummary(symbol, ["institutionOwnership", "price"], call);
          const list = summary.institutionOwnership?.ownershipList ?? [];
          const mapped = list
            .map((item, idx) => ({
              manager: item.organization ?? "manager not named",
              filed: item.reportDate ? toIsoDate(item.reportDate) : null,
              form: "13F (Yahoo)",
              value: fin(item.value),
              value_unit: "dollars",
              shares: fin(item.position),
              shares_type: "SH",
              put_call: null,
              discretion: null,
              accession: `yahoo-13f-${idx + 1}`,
            }))
            .filter((h) => !quarter || h.filed === quarter)
            .sort((a, b) => (b.shares ?? 0) - (a.shares ?? 0));

          const quarters = [
            ...new Set(mapped.map((h) => h.filed).filter((d): d is string => Boolean(d))),
          ].sort((a, b) => b.localeCompare(a));
          const offset = after ? Math.max(0, Number.parseInt(after, 10) || 0) : 0;
          const page = mapped.slice(offset, offset + limit);
          return {
            instrument: instrumentOf({
              symbol: summary.price?.symbol ?? symbol.toUpperCase(),
              longName: summary.price?.longName,
              shortName: summary.price?.shortName,
              fullExchangeName: summary.price?.exchangeName,
              currency: summary.price?.currency ?? null,
            }),
            quarter: quarter ?? quarters[0] ?? null,
            complete: false,
            quarters,
            caveats: ["Yahoo Finance reports top institutional holders rather than the full 13F universe."],
            holders: page,
            next_cursor: offset + page.length < mapped.length ? String(offset + page.length) : null,
          };
        },
      },
      corporateActions: {
        list: async (symbol, call?) => {
          const listing = listingOf(symbol);
          const today = localDate(now(), undefined);
          const answer = await called(() =>
            client.chart(
              listing.yahoo,
              { period1: "1980-01-01", period2: addDays(today, 1), interval: "1d", events: "div|split" },
              { fetchOptions: call?.signal ? { signal: call.signal } : {} },
            ),
          );
          if (!listing.venues.includes(answer.meta.exchangeName ?? "")) {
            throw elsewhere(symbol, answer.meta.fullExchangeName);
          }
          const zone = answer.meta.exchangeTimezoneName;
          const currency = instrumentOf(answer.meta).currency ?? "USD";
          const rawDivs = toArray(answer.events?.dividends);
          const rawSplits = toArray(answer.events?.splits);
          const actions = [
            ...rawDivs.flatMap((d) => {
              const dt = toDate(d.date);
              if (!dt) return [];
              return [
                {
                  ex_date: localDate(dt, zone),
                  action_type: "dividend",
                  value: fin(d.amount),
                  unit: currency,
                  cash_basis: "split_adjusted",
                  revised: false,
                },
              ];
            }),
            ...rawSplits.flatMap((s) => {
              const dt = toDate(s.date);
              const num = fin(s.numerator);
              const den = fin(s.denominator);
              if (!dt || num === null || den === null || den === 0) return [];
              return [
                {
                  ex_date: localDate(dt, zone),
                  action_type: "split",
                  value: Number((num / den).toFixed(6)),
                  unit: "ratio",
                  cash_basis: null,
                  revised: false,
                },
              ];
            }),
          ].sort((a, b) => b.ex_date.localeCompare(a.ex_date));

          return {
            instrument: instrumentOf(answer.meta),
            actions,
            through: today,
            stale: false,
          };
        },
      },
      news: {
        articles: async (query, call?) => {
          if (!client.search) {
            throw new DataError("unsupported", "Yahoo search is not available on this client", {
              source: NAME,
            });
          }
          const term = query.symbol ?? query.query ?? "US stock market";
          const res = await called(
            () =>
              client.search?.(
                term,
                { newsCount: Math.max(query.limit * 2, 16), quotesCount: 0 },
                { fetchOptions: call?.signal ? { signal: call.signal } : {} },
              ) as Promise<YahooSearchResult>,
          );
          const mapped: CachedArticle[] = (res.news ?? [])
            .map((item, idx) => {
              const dt = toDate(item.providerPublishTime);
              const publishedAt = dt ? dt.toISOString() : null;
              const id = (item.uuid?.trim() || `yahoo-news-${idx}-${Date.now()}`).slice(0, 80);
              const related = (item.relatedTickers ?? []).filter((t): t is string => Boolean(t));
              const article: CachedArticle = {
                id,
                title: item.title ?? null,
                publisher: item.publisher ?? null,
                url: item.link ?? null,
                published_at: publishedAt,
                time_kind: publishedAt ? "published" : null,
                available_at: publishedAt,
                instruments: related,
                summary: null,
              };
              cacheArticle(article);
              return article;
            })
            .filter((article) => {
              if (query.since && article.published_at && article.published_at < query.since) return false;
              if (query.until && article.published_at && article.published_at > query.until) return false;
              return true;
            })
            .sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? ""));

          const offset = query.after ? Math.max(0, Number.parseInt(query.after, 10) || 0) : 0;
          const page = mapped.slice(offset, offset + query.limit);
          return {
            articles: page.map((a) => ({
              id: a.id,
              title: a.title,
              publisher: a.publisher,
              url: a.url,
              published_at: a.published_at,
              time_kind: a.time_kind,
              annotations: null,
            })),
            next_cursor: offset + page.length < mapped.length ? String(offset + page.length) : null,
          };
        },
        article: async (id) => {
          const cached = articleCache.get(id);
          if (!cached) {
            throw new DataError(
              "no_data",
              `Yahoo: article ${id} is not in the session cache; call news first to list recent articles`,
              { source: NAME },
            );
          }
          return {
            id: cached.id,
            title: cached.title,
            publisher: cached.publisher,
            url: cached.url,
            published_at: cached.published_at,
            time_kind: cached.time_kind,
            available_at: cached.available_at,
            word_count: null,
            annotations: { summary: cached.summary, sentiment: null, impact: null },
            topics: [],
            instruments: cached.instruments,
            events: [],
            figures: [],
            quotations: [],
          };
        },
      },
      instruments: {
        search: async (query, kind, call?) => {
          if (!client.search) {
            throw new DataError("unsupported", "Yahoo search is not available on this client", {
              source: NAME,
            });
          }
          const res = await called(
            () =>
              client.search?.(
                query,
                { quotesCount: CALLS.instrumentMatches, newsCount: 0 },
                { fetchOptions: call?.signal ? { signal: call.signal } : {} },
              ) as Promise<YahooSearchResult>,
          );
          const matches: InstrumentMatch[] = (res.quotes ?? [])
            .filter((q): q is NonNullable<typeof q> & { symbol: string } => Boolean(q?.symbol))
            .map((q): InstrumentMatch => {
              const type = yahooQuoteType(q.quoteType);
              const serves: Capability[] =
                type === "stock"
                  ? [
                      "quotes",
                      "priceHistory",
                      "technicals",
                      "profiles",
                      "statements",
                      "filings",
                      "ownership",
                      "corporateActions",
                    ]
                  : type === "etf" || type === "fund"
                    ? ["quotes", "priceHistory", "technicals", "profiles", "corporateActions"]
                    : ["quotes", "priceHistory", "technicals"];
              return {
                key: q.symbol,
                name: q.longname ?? q.shortname ?? q.symbol,
                type,
                listing_state: "listed",
                serves,
              };
            })
            .filter((m) => matchesKind(m.type, kind));
          return matches;
        },
      },
      technicals: {
        latest: async (instrument, call?) => {
          const today = localDate(now(), undefined);
          // ~400 calendar days yields ~270 US trading sessions, comfortably above SMA 200 warm-up.
          const history = await daily(instrument, { from: addDays(today, -400), to: today }, call?.signal);
          if (!history.bars.length) {
            throw new DataError("no_data", `Yahoo has no daily bars for ${instrument}`, { source: NAME });
          }
          return computeTechnicals(history);
        },
      },
      markets: {
        view: async (view, call?) =>
          await buildYahooMarketView(
            async (sym, c) =>
              await called(() =>
                client.quote(sym, {}, { fetchOptions: c?.signal ? { signal: c.signal } : {} }),
              ),
            view,
            now(),
            call,
          ),
      },
    },
  } satisfies DataProvider;
}

function defaultClient(fetchImpl: typeof globalThis.fetch = fetch): YahooClient {
  const silent = { info() {}, warn() {}, error() {}, debug() {}, dir() {} };
  return new YahooFinance({
    suppressNotices: ["yahooSurvey", "ripHistorical"],
    logger: silent,
    fetch: answeredOrThrown(fetchImpl),
  } as never) as unknown as YahooClient;
}

/**
 * Every request to Yahoo ends within its time (the answer's body included), and Yahoo's API answers
 * that are not OK become errors carrying their status before the library reads them; the library
 * would otherwise print the request to the terminal.
 */
export function answeredOrThrown(
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number = REQUEST_MS.yahoo,
): typeof globalThis.fetch {
  // A wrapper lacks the `preconnect` that Bun's fetch type adds, so it is asserted to the fetch type.
  return (async (input, init) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const response = await fetchImpl(input, { ...init, signal });
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!response.ok && /^query\d\.finance\.yahoo\.com$/.test(url.hostname)) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { code: response.status });
    }
    return response;
  }) as typeof globalThis.fetch;
}

/** How Yahoo spells `symbol`, and the venues its listing may be on. */
function listingOf(key: string): { yahoo: string; venues: readonly string[] } {
  // Yahoo serves listed securities here; other kinds of instrument are another source's.
  const { kind, id: symbol } = parseInstrument(key);
  if (kind !== "security") {
    throw new DataError("unsupported", `Yahoo serves listed securities only, not ${key}`, { source: NAME });
  }
  const [mic, code] = symbol.includes(":") ? (symbol.split(":", 2) as [string, string]) : [undefined, symbol];
  if (!mic) return { yahoo: us(code), venues: US };
  const venue = VENUES[mic.toUpperCase()];
  if (!venue) {
    throw new DataError("unsupported", `Yahoo has no symbol for ${symbol}`, { source: NAME });
  }
  return { yahoo: venue.spell(code), venues: venue.venues };
}

function elsewhere(symbol: string, venue: string | undefined): DataError {
  return new DataError("unsupported", `Yahoo's ${symbol} is a listing on ${venue ?? "another venue"}`, {
    source: NAME,
  });
}

/** A yahoo-finance2 failure as a DataError: unknown symbols are no data; anything else is the source's. */
async function called<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    const error = cause as { name?: string; message?: string; code?: number | string };
    const text = String(error?.message ?? cause);
    const status = typeof error?.code === "number" ? error.code : undefined;
    // The HTTP status decides when there is one; the text only when there is not.
    if (status === 429 || (status === undefined && /too many requests/i.test(text))) {
      throw new DataError("rate_limited", "Yahoo is limiting requests", { source: NAME });
    }
    if (status === 404 || (status === undefined && /no data found|delisted|invalid symbol/i.test(text))) {
      throw new DataError("no_data", `Yahoo: ${text}`, { source: NAME });
    }
    const what = error?.name === "AbortError" ? "the request was cancelled" : text;
    throw new DataError("unavailable", `Yahoo could not be read (${what})`, { source: NAME });
  }
}

/** Currencies Yahoo quotes in a minor unit, and the major unit with its scale. */
const MINOR: Record<string, { currency: string; scale: number }> = {
  GBp: { currency: "GBP", scale: 0.01 },
  GBX: { currency: "GBP", scale: 0.01 },
  ZAc: { currency: "ZAR", scale: 0.01 },
  ILA: { currency: "ILS", scale: 0.01 },
};

function instrumentOf(raw: {
  symbol: string;
  longName?: string | undefined;
  shortName?: string | undefined;
  fullExchangeName?: string | undefined;
  currency?: string | null | undefined;
}): Instrument {
  const minor = raw.currency ? MINOR[raw.currency] : undefined;
  return {
    key: raw.symbol,
    name: raw.longName ?? raw.shortName ?? raw.symbol,
    venue: raw.fullExchangeName ?? null,
    currency: minor?.currency ?? raw.currency ?? null,
    ...(minor ? { price_scale: minor.scale } : {}),
  };
}

function quote(raw: YahooQuote): Quote {
  const date = raw.regularMarketTime ? localDate(raw.regularMarketTime, raw.exchangeTimezoneName) : null;
  return {
    instrument: instrumentOf(raw),
    quote_kind: raw.marketState === "REGULAR" ? "last" : "last_close",
    price: raw.regularMarketPrice ?? null,
    price_basis: "as traded",
    price_time: raw.regularMarketTime?.toISOString() ?? null,
    session_date: date,
    market_state: raw.marketState?.toLowerCase() ?? null,
    previous_close: raw.regularMarketPreviousClose ?? null,
    change: raw.regularMarketChange ?? null,
    change_percent: raw.regularMarketChangePercent ?? null,
    day: {
      open: raw.regularMarketOpen ?? null,
      high: raw.regularMarketDayHigh ?? null,
      low: raw.regularMarketDayLow ?? null,
      volume: raw.regularMarketVolume ?? null,
    },
    range_52w: { low: raw.fiftyTwoWeekLow ?? null, high: raw.fiftyTwoWeekHigh ?? null },
    market_cap: raw.marketCap ?? null,
  };
}

function bars(answer: YahooChart, { from, to }: { from: string; to: string }, now: Date): DailyBars {
  const zone = answer.meta.exchangeTimezoneName;
  const sessionEnd = answer.meta.currentTradingPeriod?.regular?.end;
  const today = localDate(now, zone);
  const all = answer.quotes
    .map((row) => ({ row, date: localDate(row.date, zone) }))
    // The session under way is not a daily bar yet.
    .filter(({ date }) => !(date === today && (!sessionEnd || now < sessionEnd)));
  const latest = all.at(-1)?.date;
  let left = 0;
  const shown: DailyBar[] = [];
  for (const { row, date } of all) {
    if (date < from || date > to) continue;
    const { close, adjclose } = row;
    if (!Number.isFinite(close) || !Number.isFinite(adjclose) || close === 0) {
      left++;
      continue;
    }
    const factor = (adjclose as number) / (close as number);
    const scaled = (value: number | null | undefined) =>
      typeof value === "number" && Number.isFinite(value) ? value * factor : null;
    shown.push({
      date,
      open: scaled(row.open),
      high: scaled(row.high),
      low: scaled(row.low),
      close: adjclose as number,
      volume: row.volume ?? null,
      // Yahoo does not say when a bar is final; one with a later completed session after it is taken as final.
      revision: latest !== undefined && date < latest ? "final" : "provisional",
    });
  }
  const first = answer.meta.firstTradeDate ? localDate(answer.meta.firstTradeDate, zone) : undefined;
  return {
    instrument: instrumentOf(answer.meta),
    price_basis: "split_dividend_adjusted",
    bars: shown,
    coverage: {
      from: shown[0]?.date ?? null,
      through: shown.at(-1)?.date ?? null,
      // Yahoo does not say whether every session is accounted for.
      complete: null,
      missing_sessions: left,
    },
    earlier_end: first !== undefined && first < from ? addDays(from, -1) : null,
  };
}

function fin(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Normalize a Yahoo yield value to a fraction (e.g. 0.0044 for 0.44%). */
function normalizeFraction(value: number | null): number | null {
  if (value === null) return null;
  return value > 1 ? value / 100 : value;
}

function toIsoDate(value: Date | number): string {
  const dt = value instanceof Date ? value : new Date(value > 1e12 ? value : value * 1000);
  return dt.toISOString().slice(0, 10);
}

function toDate(value: Date | number | undefined): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const dt = new Date(value > 1e12 ? value : value * 1000);
    return Number.isFinite(dt.getTime()) ? dt : null;
  }
  return null;
}

function toArray<T>(value: T[] | Record<string, T> | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : Object.values(value);
}

function parseInsiderAction(text: string | undefined): { code: string | null; ad: string | null } {
  const lower = (text ?? "").toLowerCase();
  if (/sale/.test(lower)) return { code: "S", ad: "D" };
  if (/purchase|buy/.test(lower)) return { code: "P", ad: "A" };
  if (/exercise|conversion/.test(lower)) return { code: "M", ad: "A" };
  if (/award|grant/.test(lower)) return { code: "A", ad: "A" };
  if (/gift/.test(lower)) return { code: "G", ad: "D" };
  if (/tax|withhold/.test(lower)) return { code: "F", ad: "D" };
  return { code: null, ad: null };
}

function yahooQuoteType(raw: string | undefined): string {
  switch ((raw ?? "").toUpperCase()) {
    case "EQUITY":
      return "stock";
    case "ETF":
      return "etf";
    case "INDEX":
      return "index";
    case "FUTURE":
      return "future";
    case "CURRENCY":
      return "fx";
    case "CRYPTOCURRENCY":
      return "crypto";
    case "MUTUALFUND":
      return "fund";
    default:
      return (raw ?? "other").toLowerCase();
  }
}

function matchesKind(type: string | null | undefined, kind: string | undefined): boolean {
  if (!kind) return true;
  if (kind === "security") return type === "stock" || type === "etf" || type === "fund";
  if (kind === "series") return type === "index";
  return type === kind;
}

/** The date of `instant` at the exchange (UTC when the zone is unknown). */
function localDate(instant: Date, zone: string | undefined): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone ?? "UTC" }).format(instant);
}
