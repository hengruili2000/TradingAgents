// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Curated Yahoo Finance market views for `markets(view)`. Each view fetches live quotes for its
 * symbol basket and formats rows & summary to match `src/tools/markets.ts`.
 */

import { errorText } from "../../contracts/index.js";
import type { Call, MarketView, MarketViewName } from "../capabilities.js";
import { DataError } from "../errors.js";

export type RawMarketQuote = {
  symbol: string;
  longName?: string;
  shortName?: string;
  currency?: string;
  marketState?: string;
  regularMarketPrice?: number;
  regularMarketChange?: number;
  regularMarketChangePercent?: number;
  regularMarketVolume?: number;
  regularMarketTime?: Date;
  exchangeTimezoneName?: string;
};

type BasketItem = {
  symbol: string;
  label: string;
  maturity?: string;
  isYield?: boolean;
};

const SECTORS: readonly BasketItem[] = [
  { symbol: "XLK", label: "Technology (XLK)" },
  { symbol: "XLF", label: "Financials (XLF)" },
  { symbol: "XLV", label: "Health Care (XLV)" },
  { symbol: "XLE", label: "Energy (XLE)" },
  { symbol: "XLY", label: "Consumer Discretionary (XLY)" },
  { symbol: "XLP", label: "Consumer Staples (XLP)" },
  { symbol: "XLI", label: "Industrials (XLI)" },
  { symbol: "XLU", label: "Utilities (XLU)" },
  { symbol: "XLB", label: "Materials (XLB)" },
  { symbol: "XLRE", label: "Real Estate (XLRE)" },
  { symbol: "XLC", label: "Communication Services (XLC)" },
];

const INDICES: readonly BasketItem[] = [
  { symbol: "^GSPC", label: "S&P 500" },
  { symbol: "^DJI", label: "Dow Jones Industrial Average" },
  { symbol: "^IXIC", label: "Nasdaq Composite" },
  { symbol: "^NDX", label: "Nasdaq 100" },
  { symbol: "^RUT", label: "Russell 2000" },
  { symbol: "^MID", label: "S&P MidCap 400" },
  { symbol: "^NYA", label: "NYSE Composite" },
];

const LIQUID_US_MOVERS: readonly BasketItem[] = [
  { symbol: "AAPL", label: "Apple" },
  { symbol: "MSFT", label: "Microsoft" },
  { symbol: "NVDA", label: "NVIDIA" },
  { symbol: "AMZN", label: "Amazon" },
  { symbol: "GOOGL", label: "Alphabet" },
  { symbol: "META", label: "Meta Platforms" },
  { symbol: "TSLA", label: "Tesla" },
  { symbol: "AVGO", label: "Broadcom" },
  { symbol: "JPM", label: "JPMorgan Chase" },
  { symbol: "V", label: "Visa" },
  { symbol: "LLY", label: "Eli Lilly" },
  { symbol: "UNH", label: "UnitedHealth" },
  { symbol: "XOM", label: "Exxon Mobil" },
  { symbol: "COST", label: "Costco" },
  { symbol: "AMD", label: "AMD" },
  { symbol: "NFLX", label: "Netflix" },
  { symbol: "ORCL", label: "Oracle" },
  { symbol: "CRM", label: "Salesforce" },
  { symbol: "BAC", label: "Bank of America" },
  { symbol: "PLTR", label: "Palantir" },
];

const BASKETS: Record<MarketViewName, readonly BasketItem[]> = {
  equity_summary: [
    { symbol: "^GSPC", label: "S&P 500" },
    { symbol: "^DJI", label: "Dow Jones" },
    { symbol: "^IXIC", label: "Nasdaq Composite" },
    { symbol: "^RUT", label: "Russell 2000" },
    { symbol: "^VIX", label: "CBOE VIX" },
    ...SECTORS,
  ],
  indices: INDICES,
  sectors: SECTORS,
  sector_rotation: SECTORS,
  gainers: LIQUID_US_MOVERS,
  losers: LIQUID_US_MOVERS,
  most_active: LIQUID_US_MOVERS,
  volatility: [
    { symbol: "^VIX", label: "VIX Spot" },
    { symbol: "^VIX9D", label: "VIX 9-Day" },
    { symbol: "^VIX3M", label: "VIX 3-Month" },
    { symbol: "^VIX6M", label: "VIX 6-Month" },
    { symbol: "^VIX1Y", label: "VIX 1-Year" },
  ],
  yield_curve: [
    { symbol: "^IRX", label: "US 3-Month T-Bill Yield", maturity: "3M", isYield: true },
    { symbol: "^FVX", label: "US 5-Year Treasury Yield", maturity: "5Y", isYield: true },
    { symbol: "^TNX", label: "US 10-Year Treasury Yield", maturity: "10Y", isYield: true },
    { symbol: "^TYX", label: "US 30-Year Treasury Yield", maturity: "30Y", isYield: true },
  ],
  central_banks: [
    { symbol: "^IRX", label: "US 3-Month T-Bill Yield", isYield: true },
    { symbol: "^TNX", label: "US 10-Year Treasury Yield", isYield: true },
    { symbol: "SHY", label: "US 1-3Y Treasury ETF (SHY)" },
    { symbol: "TLT", label: "US 20+Y Treasury ETF (TLT)" },
  ],
  rate_indicators: [
    { symbol: "^IRX", label: "US 3-Month T-Bill Yield", isYield: true },
    { symbol: "^FVX", label: "US 5-Year Treasury Yield", isYield: true },
    { symbol: "^TNX", label: "US 10-Year Treasury Yield", isYield: true },
    { symbol: "^TYX", label: "US 30-Year Treasury Yield", isYield: true },
    { symbol: "^MOVE", label: "ICE BofA MOVE Index" },
    { symbol: "SHY", label: "iShares 1-3Y Treasury ETF" },
    { symbol: "IEF", label: "iShares 7-10Y Treasury ETF" },
    { symbol: "TLT", label: "iShares 20+Y Treasury ETF" },
  ],
  credit_spreads: [
    { symbol: "HYG", label: "High Yield Corporate Bond ETF (HYG)" },
    { symbol: "JNK", label: "SPDR High Yield Bond ETF (JNK)" },
    { symbol: "LQD", label: "Investment Grade Corporate Bond ETF (LQD)" },
    { symbol: "EMB", label: "Emerging Markets USD Bond ETF (EMB)" },
    { symbol: "BKLN", label: "Senior Loan ETF (BKLN)" },
    { symbol: "TLT", label: "US 20+Y Treasury ETF (TLT)" },
  ],
  tips_breakevens: [
    { symbol: "TIP", label: "iShares TIPS Bond ETF (TIP)" },
    { symbol: "STIP", label: "iShares 0-5Y TIPS Bond ETF (STIP)" },
    { symbol: "SCHP", label: "Schwab US TIPS ETF (SCHP)" },
    { symbol: "IEF", label: "iShares 7-10Y Treasury ETF (IEF)" },
    { symbol: "TLT", label: "iShares 20+Y Treasury ETF (TLT)" },
  ],
  energy: [
    { symbol: "CL=F", label: "WTI Crude Oil Futures" },
    { symbol: "BZ=F", label: "Brent Crude Oil Futures" },
    { symbol: "NG=F", label: "Henry Hub Natural Gas Futures" },
    { symbol: "RB=F", label: "RBOB Gasoline Futures" },
    { symbol: "HO=F", label: "Heating Oil Futures" },
  ],
  metals: [
    { symbol: "GC=F", label: "Gold Futures" },
    { symbol: "SI=F", label: "Silver Futures" },
    { symbol: "HG=F", label: "Copper Futures" },
    { symbol: "PL=F", label: "Platinum Futures" },
    { symbol: "PA=F", label: "Palladium Futures" },
  ],
  agriculture: [
    { symbol: "ZC=F", label: "Corn Futures" },
    { symbol: "ZW=F", label: "Wheat Futures" },
    { symbol: "ZS=F", label: "Soybean Futures" },
    { symbol: "KC=F", label: "Coffee Futures" },
    { symbol: "SB=F", label: "Sugar Futures" },
    { symbol: "CT=F", label: "Cotton Futures" },
  ],
  livestock: [
    { symbol: "LE=F", label: "Live Cattle Futures" },
    { symbol: "GF=F", label: "Feeder Cattle Futures" },
    { symbol: "HE=F", label: "Lean Hogs Futures" },
  ],
  commodity_benchmarks: [
    { symbol: "DBC", label: "Invesco DB Commodity Index ETF (DBC)" },
    { symbol: "GSG", label: "iShares S&P GSCI Commodity ETF (GSG)" },
    { symbol: "GLD", label: "SPDR Gold Shares (GLD)" },
    { symbol: "SLV", label: "iShares Silver Trust (SLV)" },
    { symbol: "USO", label: "United States Oil Fund (USO)" },
    { symbol: "UNG", label: "United States Natural Gas Fund (UNG)" },
  ],
  fx: [
    { symbol: "EURUSD=X", label: "EUR/USD" },
    { symbol: "GBPUSD=X", label: "GBP/USD" },
    { symbol: "USDJPY=X", label: "USD/JPY" },
    { symbol: "USDCHF=X", label: "USD/CHF" },
    { symbol: "AUDUSD=X", label: "AUD/USD" },
    { symbol: "USDCAD=X", label: "USD/CAD" },
    { symbol: "USDCNY=X", label: "USD/CNY" },
    { symbol: "DX-Y.NYB", label: "US Dollar Index (DXY)" },
  ],
  crypto: [
    { symbol: "BTC-USD", label: "Bitcoin (BTC)" },
    { symbol: "ETH-USD", label: "Ethereum (ETH)" },
    { symbol: "SOL-USD", label: "Solana (SOL)" },
    { symbol: "BNB-USD", label: "BNB" },
    { symbol: "XRP-USD", label: "XRP" },
    { symbol: "ADA-USD", label: "Cardano (ADA)" },
    { symbol: "DOGE-USD", label: "Dogecoin (DOGE)" },
    { symbol: "AVAX-USD", label: "Avalanche (AVAX)" },
  ],
  cross_asset: [
    { symbol: "^GSPC", label: "S&P 500" },
    { symbol: "^VIX", label: "CBOE VIX" },
    { symbol: "^TNX", label: "US 10Y Treasury Yield", isYield: true },
    { symbol: "DX-Y.NYB", label: "US Dollar Index (DXY)" },
    { symbol: "GC=F", label: "Gold Futures" },
    { symbol: "CL=F", label: "WTI Crude Oil Futures" },
    { symbol: "BTC-USD", label: "Bitcoin (BTC)" },
    { symbol: "HYG", label: "High Yield Credit (HYG)" },
    { symbol: "TLT", label: "Long-Duration Treasuries (TLT)" },
  ],
  macro: [
    { symbol: "^GSPC", label: "S&P 500" },
    { symbol: "^IRX", label: "US 3M T-Bill Yield", isYield: true },
    { symbol: "^TNX", label: "US 10Y Treasury Yield", isYield: true },
    { symbol: "^VIX", label: "CBOE VIX" },
    { symbol: "DX-Y.NYB", label: "US Dollar Index (DXY)" },
    { symbol: "CL=F", label: "WTI Crude Oil" },
    { symbol: "GC=F", label: "Gold" },
    { symbol: "TIP", label: "TIPS ETF (TIP)" },
    { symbol: "HYG", label: "High Yield Credit (HYG)" },
    { symbol: "LQD", label: "Investment Grade Credit (LQD)" },
  ],
};

export async function buildYahooMarketView(
  fetchQuote: (symbol: string, call?: Call) => Promise<RawMarketQuote | undefined>,
  view: MarketViewName,
  now: Date,
  call?: Call,
): Promise<MarketView> {
  const basket = BASKETS[view];
  const settled = await Promise.allSettled(basket.map((item) => fetchQuote(item.symbol, call)));
  const hits: Array<{ item: BasketItem; quote: RawMarketQuote }> = [];
  const missing: { key: string; reason?: string | null }[] = [];

  for (let i = 0; i < basket.length; i++) {
    const item = basket[i] as BasketItem;
    const outcome = settled[i] as PromiseSettledResult<RawMarketQuote | undefined>;
    if (outcome.status === "fulfilled" && outcome.value && outcome.value.regularMarketPrice !== undefined) {
      hits.push({ item, quote: outcome.value });
    } else {
      const reason = outcome.status === "rejected" ? errorText(outcome.reason) : "no quote returned";
      missing.push({ key: item.symbol, reason });
    }
  }

  if (!hits.length) {
    throw new DataError("unavailable", `Yahoo could not load market view ${view}`, {
      source: "Yahoo",
    });
  }

  const dates = hits
    .map(({ quote }) => quote.regularMarketTime?.toISOString().slice(0, 10))
    .filter((d): d is string => Boolean(d))
    .sort();
  const through = dates.at(-1) ?? now.toISOString().slice(0, 10);

  const coverage = {
    requested: basket.length,
    measured: hits.length,
    byReason: missing.length ? [{ reason: "unavailable", count: missing.length }] : [],
  };

  if (view === "volatility") {
    const bySym = new Map(hits.map(({ item, quote }) => [item.symbol, quote]));
    const term = (sym: string) => {
      const q = bySym.get(sym);
      return q
        ? { price: q.regularMarketPrice ?? null, change_percent: q.regularMarketChangePercent ?? null }
        : null;
    };
    const spot = term("^VIX");
    const vix3m = term("^VIX3M");
    const structure =
      spot?.price !== null && spot?.price !== undefined && vix3m?.price !== null && vix3m?.price !== undefined
        ? spot.price < vix3m.price
          ? "contango"
          : spot.price > vix3m.price
            ? "backwardation"
            : "flat"
        : null;
    return {
      rows: [],
      summary: {
        spot,
        vix_9d: term("^VIX9D"),
        vix_3m: vix3m,
        vix_6m: term("^VIX6M"),
        vix_1y: term("^VIX1Y"),
        structure,
      },
      missing,
      coverage,
      through,
      stale: false,
      more: false,
    };
  }

  if (view === "yield_curve") {
    const rows = hits.map(({ item, quote }) => ({
      maturity: item.maturity ?? item.symbol,
      instrument: item.label,
      symbol: item.symbol,
      unit: { kind: "percent" },
      latest: { value: quote.regularMarketPrice ?? null },
      change: {
        absolute: quote.regularMarketChange ?? null,
        percent: quote.regularMarketChangePercent ?? null,
        absolute_unit: { kind: "percentage_points" },
      },
    }));
    const tenY = hits.find((h) => h.item.symbol === "^TNX")?.quote.regularMarketPrice;
    const threeM = hits.find((h) => h.item.symbol === "^IRX")?.quote.regularMarketPrice;
    const spread10y3m =
      typeof tenY === "number" && typeof threeM === "number" ? Number((tenY - threeM).toFixed(3)) : null;
    return {
      rows,
      summary: {
        curve_date: through,
        ...(spread10y3m !== null ? { spread_10y_3m_pct_pts: spread10y3m } : {}),
      },
      missing,
      coverage,
      through,
      stale: false,
      more: false,
    };
  }

  let rows = hits.map(({ item, quote }) => ({
    instrument: `${item.symbol} (${item.label})`,
    symbol: item.symbol,
    name: quote.shortName ?? quote.longName ?? item.label,
    price: quote.regularMarketPrice ?? null,
    change: {
      absolute: quote.regularMarketChange ?? null,
      percent: quote.regularMarketChangePercent ?? null,
      ...(item.isYield ? { absolute_unit: { kind: "percentage_points" } } : {}),
    },
    ...(quote.regularMarketVolume !== undefined ? { volume: quote.regularMarketVolume } : {}),
    market_state: quote.marketState?.toLowerCase() ?? null,
  }));

  const summary: Record<string, unknown> = {};

  if (view === "sectors" || view === "sector_rotation") {
    rows = [...rows].sort((a, b) => (b.change.percent ?? -Infinity) - (a.change.percent ?? -Infinity));
    if (view === "sector_rotation" && rows.length >= 2) {
      summary.leading = rows.slice(0, 3).map((r) => r.symbol);
      summary.lagging = rows.slice(-3).map((r) => r.symbol);
    }
  } else if (view === "gainers") {
    rows = [...rows]
      .sort((a, b) => (b.change.percent ?? -Infinity) - (a.change.percent ?? -Infinity))
      .slice(0, 10);
    summary.universe = "liquid US large-cap benchmarks";
  } else if (view === "losers") {
    rows = [...rows]
      .sort((a, b) => (a.change.percent ?? Infinity) - (b.change.percent ?? Infinity))
      .slice(0, 10);
    summary.universe = "liquid US large-cap benchmarks";
  } else if (view === "most_active") {
    rows = [...rows].sort((a, b) => (b.volume ?? -Infinity) - (a.volume ?? -Infinity)).slice(0, 10);
    summary.universe = "liquid US large-cap benchmarks";
  } else if (view === "equity_summary") {
    const advancing = rows.filter((r) => (r.change.percent ?? 0) > 0).length;
    const declining = rows.filter((r) => (r.change.percent ?? 0) < 0).length;
    summary.breadth = { advancing, declining, unchanged: rows.length - advancing - declining };
  }

  return {
    rows,
    summary,
    missing,
    coverage,
    through,
    stale: false,
    more: false,
  };
}
