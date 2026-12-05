// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The one place that says which providers serve each capability, in order: Tauric first (when
 * configured), then keyless public US data providers (SEC EDGAR, Yahoo Finance, FRED) and
 * Polymarket for prediction-market odds. A provider that is not configured, or does not implement
 * the method asked, is skipped.
 */
import type { Capability } from "./capabilities.js";

export type ProviderName = "tauric" | "sec" | "yahoo" | "fred" | "polymarket";

export const ROUTES: { readonly [Name in Capability]: readonly ProviderName[] } = {
  quotes: ["tauric", "yahoo"],
  priceHistory: ["tauric", "yahoo"],
  statements: ["tauric", "sec"],
  filings: ["tauric", "sec"],
  news: ["tauric", "yahoo"],
  profiles: ["tauric", "yahoo"],
  ownership: ["tauric", "yahoo"],
  corporateActions: ["tauric", "yahoo"],
  technicals: ["tauric", "yahoo"],
  macroSeries: ["tauric", "fred"],
  instruments: ["tauric", "yahoo"],
  syntheses: ["tauric"],
  crossSections: ["tauric"],
  markets: ["tauric", "yahoo"],
  predictionMarkets: ["polymarket"],
};
