// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Computes latest-session technical indicators from Yahoo daily bars, matching the definitions in
 * `src/tools/technicals.ts` and `src/compute/indicators.ts`.
 */

import { type Bars, indicatorsOf } from "../../compute/indicators.js";
import type { DailyBars, TechnicalsAnswer } from "../capabilities.js";

function lastDefined(values: readonly (number | null)[] | undefined): number | null {
  if (!values) return null;
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function zScore(closes: readonly number[], window: number): number | null {
  if (closes.length < window) return null;
  const slice = closes.slice(-window);
  const mean = slice.reduce((sum, v) => sum + v, 0) / window;
  const variance = slice.reduce((sum, v) => sum + (v - mean) ** 2, 0) / window;
  const std = Math.sqrt(variance);
  if (std === 0) return null;
  return ((slice.at(-1) as number) - mean) / std;
}

function cci14(highs: readonly number[], lows: readonly number[], closes: readonly number[]): number | null {
  const n = 14;
  if (closes.length < n) return null;
  const tp: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    tp.push(((highs[i] as number) + (lows[i] as number) + (closes[i] as number)) / 3);
  }
  const mean = tp.reduce((s, v) => s + v, 0) / n;
  const mad = tp.reduce((s, v) => s + Math.abs(v - mean), 0) / n;
  if (mad === 0) return null;
  return ((tp.at(-1) as number) - mean) / (0.015 * mad);
}

function mfi14(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  volumes: readonly number[],
): number | null {
  const n = 14;
  if (closes.length <= n) return null;
  let pos = 0;
  let neg = 0;
  const start = closes.length - n;
  for (let i = start; i < closes.length; i++) {
    const tp = ((highs[i] as number) + (lows[i] as number) + (closes[i] as number)) / 3;
    const prevTp = ((highs[i - 1] as number) + (lows[i - 1] as number) + (closes[i - 1] as number)) / 3;
    const flow = tp * (volumes[i] as number);
    if (tp > prevTp) pos += flow;
    else if (tp < prevTp) neg += flow;
  }
  if (pos + neg === 0) return null;
  if (neg === 0) return 100;
  return 100 - 100 / (1 + pos / neg);
}

function vwma20(closes: readonly number[], volumes: readonly number[]): number | null {
  const n = 20;
  if (closes.length < n) return null;
  let pv = 0;
  let vol = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const v = volumes[i] as number;
    pv += (closes[i] as number) * v;
    vol += v;
  }
  return vol > 0 ? pv / vol : null;
}

function emaSeries(values: readonly number[], n: number): (number | null)[] {
  const out: (number | null)[] = values.map(() => null);
  if (values.length < n) return out;
  let level = 0;
  for (let i = 0; i < n; i++) level += values[i] as number;
  level /= n;
  out[n - 1] = level;
  const alpha = 2 / (n + 1);
  for (let i = n; i < values.length; i++) {
    level = ((values[i] as number) - level) * alpha + level;
    out[i] = level;
  }
  return out;
}

function pvo1226(volumes: readonly number[]): number | null {
  if (volumes.length < 26) return null;
  const fast = lastDefined(emaSeries(volumes, 12));
  const slow = lastDefined(emaSeries(volumes, 26));
  if (fast === null || slow === null || slow === 0) return null;
  return ((fast - slow) / slow) * 100;
}

function compareSide(a: number | null, b: number | null): "above" | "below" | null {
  if (a === null || b === null) return null;
  return a >= b ? "above" : "below";
}

export function computeTechnicals(daily: DailyBars): TechnicalsAnswer {
  const usable = daily.bars.filter(
    (bar): bar is typeof bar & { close: number } =>
      typeof bar.close === "number" && Number.isFinite(bar.close),
  );
  const dates = usable.map((b) => b.date);
  const closes = usable.map((b) => b.close);
  const highs = usable.map((b) => (typeof b.high === "number" && Number.isFinite(b.high) ? b.high : null));
  const lows = usable.map((b) => (typeof b.low === "number" && Number.isFinite(b.low) ? b.low : null));
  const bars: Bars = { dates, highs, lows, closes };

  const { columns } = indicatorsOf(
    bars,
    [
      { name: "rsi", periods: [14] },
      { name: "macd", periods: [12, 26, 9] },
      { name: "sma", periods: [50, 200] },
      { name: "ema", periods: [10, 50] },
      { name: "bollinger", periods: [20] },
      { name: "atr", periods: [14] },
      { name: "atr", periods: [5] },
      { name: "stochastic", periods: [9, 3] },
      { name: "adx", periods: [14] },
      { name: "roc", periods: [1] },
    ],
    0,
  );

  const hasRange = highs.every((v): v is number => v !== null) && lows.every((v): v is number => v !== null);
  const volumes = usable.map((b) =>
    typeof b.volume === "number" && Number.isFinite(b.volume) && b.volume >= 0 ? b.volume : null,
  );
  const volumeAvailable =
    usable.length > 0 && volumes.every((v): v is number => v !== null) && volumes.some((v) => v > 0);

  const lastBar = usable.at(-1);
  const lastClose = lastBar?.close ?? null;
  const sma50 = lastDefined(columns.sma_50);
  const sma200 = lastDefined(columns.sma_200);
  const settled = [...usable].reverse().find((b) => b.revision === "final")?.date ?? null;

  return {
    instrument: daily.instrument ?? null,
    through: lastBar?.date ?? null,
    last_value: lastBar ? { value: lastBar.close, date: lastBar.date } : null,
    window: {
      bars: usable.length,
      missing: [],
      settled_through: settled,
    },
    price_basis: daily.price_basis,
    volume_available: volumeAvailable,
    history_rows: usable.length,
    rows_needed: 200,
    rsi: lastDefined(columns.rsi_14),
    macd: lastDefined(columns.macd_12_26_9),
    macd_signal: lastDefined(columns.macd_signal_12_26_9),
    macd_histogram: lastDefined(columns.macd_histogram_12_26_9),
    sma_50: sma50,
    sma_200: sma200,
    ema_10: lastDefined(columns.ema_10),
    ema_50: lastDefined(columns.ema_50),
    bb_upper: lastDefined(columns.bb_upper_20),
    bb_middle: lastDefined(columns.bb_middle_20),
    bb_lower: lastDefined(columns.bb_lower_20),
    atr: lastDefined(columns.atr_14),
    atr_5: lastDefined(columns.atr_5),
    stochastic_k: lastDefined(columns.stoch_k_9_3),
    stochastic_d: lastDefined(columns.stoch_d_9_3),
    cci: hasRange ? cci14(highs as number[], lows as number[], closes) : null,
    adx: lastDefined(columns.adx_14),
    z_score_75: zScore(closes, 75),
    roc: lastDefined(columns.roc_1),
    mfi:
      hasRange && volumeAvailable
        ? mfi14(highs as number[], lows as number[], closes, volumes as number[])
        : null,
    vwma: volumeAvailable ? vwma20(closes, volumes as number[]) : null,
    pvo: volumeAvailable ? pvo1226(volumes as number[]) : null,
    price_vs_sma50: compareSide(lastClose, sma50),
    price_vs_sma200: compareSide(lastClose, sma200),
    sma50_vs_sma200: compareSide(sma50, sma200),
  };
}
