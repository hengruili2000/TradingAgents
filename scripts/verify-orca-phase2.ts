// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Automated verification for Orca Phase 2 (keyless public US market data providers: SEC EDGAR,
 * extended Yahoo Finance, FRED public CSV, and relaxed specialist agent gating).
 * Exercises deterministic unit fixtures + compiled `dist-bin/tradingagents` with empty TRADINGAGENTS_HOME.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseFredCsv } from "../src/data/fred/provider.js";
import {
  extractFilingSection,
  extractStatementFromFacts,
  type SecCompanyFacts,
} from "../src/data/sec/provider.js";
import { createEngine } from "../src/engine/factory.js";

const BIN = resolve(process.argv[2] ?? "dist-bin/tradingagents");

type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
};

function runBin(args: string[], home: string): RunResult {
  const result = spawnSync(BIN, args, {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      TRADINGAGENTS_HOME: home,
      TRADINGAGENTS_NO_UPDATE_CHECK: "1",
    },
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runDeterministicUnitTests(): void {
  // 1. SEC XBRL annual & quarterly extraction (verifies DCF line names, YTD filtering, pagination)
  const fixtureFacts: SecCompanyFacts = {
    cik: 320193,
    entityName: "Apple Inc.",
    facts: {
      "us-gaap": {
        NetCashProvidedByUsedInOperatingActivities: {
          units: {
            USD: [
              // FY2025 (364 days)
              {
                start: "2024-09-29",
                end: "2025-09-27",
                val: 118_254_000_000,
                accn: "0000320193-25-000079",
                form: "10-K",
                filed: "2025-10-31",
                fp: "FY",
              },
              // FY2024 (364 days)
              {
                start: "2023-10-01",
                end: "2024-09-28",
                val: 110_543_000_000,
                accn: "0000320193-24-000123",
                form: "10-K",
                filed: "2024-11-01",
                fp: "FY",
              },
              // Single quarter Q3 2025 (91 days)
              {
                start: "2025-03-30",
                end: "2025-06-28",
                val: 28_900_000_000,
                accn: "0000320193-25-000050",
                form: "10-Q",
                filed: "2025-08-01",
                fp: "Q3",
              },
              // 9M YTD 2025 (273 days) - MUST be excluded from quarterly!
              {
                start: "2024-09-29",
                end: "2025-06-28",
                val: 88_100_000_000,
                accn: "0000320193-25-000050",
                form: "10-Q",
                filed: "2025-08-01",
                fp: "Q3",
              },
            ],
          },
        },
        PaymentsToAcquirePropertyPlantAndEquipment: {
          units: {
            USD: [
              {
                start: "2024-09-29",
                end: "2025-09-27",
                val: 9_447_000_000,
                accn: "0000320193-25-000079",
                form: "10-K",
                filed: "2025-10-31",
                fp: "FY",
              },
              {
                start: "2023-10-01",
                end: "2024-09-28",
                val: 10_959_000_000,
                accn: "0000320193-24-000123",
                form: "10-K",
                filed: "2024-11-01",
                fp: "FY",
              },
              {
                start: "2025-03-30",
                end: "2025-06-28",
                val: 2_300_000_000,
                accn: "0000320193-25-000050",
                form: "10-Q",
                filed: "2025-08-01",
                fp: "Q3",
              },
            ],
          },
        },
        InterestPaidNet: {
          units: {
            USD: [
              {
                start: "2024-09-29",
                end: "2025-09-27",
                val: 3_700_000_000,
                accn: "0000320193-25-000079",
                form: "10-K",
                filed: "2025-10-31",
                fp: "FY",
              },
            ],
          },
        },
        ShareBasedCompensation: {
          units: {
            USD: [
              {
                start: "2024-09-29",
                end: "2025-09-27",
                val: 11_688_000_000,
                accn: "0000320193-25-000079",
                form: "10-K",
                filed: "2025-10-31",
                fp: "FY",
              },
            ],
          },
        },
      },
    },
  };

  const annual = extractStatementFromFacts(fixtureFacts, {
    ticker: "AAPL",
    title: "Apple Inc.",
    cik10: "0000320193",
    statement: "cash_flow",
    periodType: "annual",
    limit: 1,
  });
  assert.equal(annual.periods.length, 1);
  assert.equal(annual.periods[0]?.period_end, "2025-09-27");
  assert.equal(annual.next_cursor, "2025-09-27");
  const lineNames = new Set(annual.periods[0]?.lines.map((l) => l.line));
  assert.ok(lineNames.has("Net Cash from Operating Activities"));
  assert.ok(lineNames.has("Payments to Acquire PP&E"));
  assert.ok(lineNames.has("Interest Paid, Excluding Capitalized Interest, Operating Activities"));
  assert.ok(lineNames.has("Share-Based Compensation"));

  const page2 = extractStatementFromFacts(fixtureFacts, {
    ticker: "AAPL",
    title: "Apple Inc.",
    cik10: "0000320193",
    statement: "cash_flow",
    periodType: "annual",
    limit: 1,
    after: annual.next_cursor ?? undefined,
  });
  assert.equal(page2.periods.length, 1);
  assert.equal(page2.periods[0]?.period_end, "2024-09-28");
  assert.equal(page2.next_cursor, null);

  const quarterly = extractStatementFromFacts(fixtureFacts, {
    ticker: "AAPL",
    title: "Apple Inc.",
    cik10: "0000320193",
    statement: "cash_flow",
    periodType: "quarterly",
    limit: 3,
  });
  assert.equal(quarterly.periods.length, 1);
  const qOcf = quarterly.periods[0]?.lines.find((l) => l.line === "Net Cash from Operating Activities");
  assert.equal(qOcf?.value, 28_900_000_000, "quarterly extraction must exclude 9M YTD cumulative fact");
  console.log("  [PASS] unit: SEC XBRL annual/quarterly extraction + DCF line names + pagination");

  // 2. SEC filing section extraction (skips TOC, strips HTML/iXBRL)
  const fixtureHtml = `
    <html>
      <head><style>.x{color:red}</style></head>
      <body>
        <div>Table of Contents</div>
        <p>Item 1A. Risk Factors ... 5</p>
        <p>Item 1B. Unresolved Staff Comments ... 18</p>
        <div><h2>Item 1A. Risk Factors</h2>
        <p>The Company&rsquo;s business, reputation, results of operations, financial condition and stock price can be affected by a number of factors, whether currently known or unknown, including those described below. Supply chain disruptions and macroeconomic volatility could materially affect revenue and gross margins across global markets.</p>
        </div>
        <div><h2>Item 1B. Unresolved Staff Comments</h2><p>None.</p></div>
      </body>
    </html>
  `;
  const extracted = extractFilingSection(fixtureHtml, "10-K", "risk_factors");
  assert.ok(extracted, "expected Item 1A risk_factors to be extracted");
  assert.ok(extracted.includes("Supply chain disruptions"), "expected body text, not TOC entry");
  assert.ok(!extracted.includes("<h2>") && !extracted.includes("Unresolved Staff Comments"));
  console.log("  [PASS] unit: SEC filing HTML stripping & section extraction");

  // 3. FRED CSV parsing
  const fixtureCsv = [
    "observation_date,DTB3",
    "2026-01-02,4.22",
    "2026-01-03,.",
    "2026-01-05,4.20",
    "2026-01-06,4.18",
    "2026-01-07,4.19",
  ].join("\n");
  const parsed = parseFredCsv(fixtureCsv, "DTB3", { limit: 2, end: "2026-01-06" });
  assert.equal(parsed.series.key, "dtb3");
  assert.equal(parsed.observations.length, 2);
  assert.equal(parsed.observations[0]?.period.start, "2026-01-05");
  assert.equal(parsed.observations[0]?.value, 4.2);
  assert.equal(parsed.observations[1]?.period.start, "2026-01-06");
  assert.equal(parsed.observations[1]?.value, 4.18);
  assert.equal(parsed.coverage?.continue_end, "2026-01-02");
  console.log("  [PASS] unit: FRED CSV parsing (missing '.', end filter, continue_end)");

  // 4. createEngine() without tauricKey offers all 4 built-in specialists & all 16 built-in skills
  const engine = createEngine({
    model: {
      provider: "openai-compatible",
      model: "test-model",
      baseURL: "http://127.0.0.1:1/v1",
      thinking: "none",
      sampling: { thinking: {}, plain: {} },
    },
    version: "1.0.2",
  });
  const offered = engine.offered();
  assert.deepEqual(
    [...offered.agents].sort(),
    ["equity", "macro", "quant", "risk"],
    `expected all 4 specialist agents without tauricKey, got ${offered.agents.join(", ")}`,
  );
  assert.equal(
    offered.skills.length,
    16,
    `expected all 16 built-in skills without tauricKey, got ${offered.skills.length}`,
  );
  console.log(
    "  [PASS] unit: createEngine() offers all 4 specialists + 16 built-in skills without tauricKey",
  );
}

function callTool(
  ws: string,
  home: string,
  name: string,
  args: Record<string, unknown>,
): {
  ok: boolean;
  evidenceId?: string | undefined;
  output?: string | undefined;
  payload?: Record<string, unknown> | undefined;
  raw: RunResult;
} {
  const res = runBin(
    ["tool", "call", name, "--workspace", ws, "--json", "--args", JSON.stringify(args)],
    home,
  );
  let parsed: { ok?: boolean; evidenceId?: string; output?: string; payload?: Record<string, unknown> } = {};
  try {
    parsed = JSON.parse(res.stdout) as typeof parsed;
  } catch {
    // non-JSON failure
  }
  return {
    ok: res.status === 0 && parsed.ok === true,
    evidenceId: parsed.evidenceId,
    output: parsed.output,
    payload: parsed.payload,
    raw: res,
  };
}

async function main(): Promise<void> {
  console.log(`Verifying Phase 2 with binary: ${BIN}`);
  runDeterministicUnitTests();

  const root = await fs.mkdtemp(join(tmpdir(), "ta-orca-phase2-"));
  const home = join(root, "home");
  await fs.mkdir(home, { recursive: true });

  try {
    // 1. tool list --json with zero keys
    const listRes = runBin(["tool", "list", "--json"], home);
    assert.equal(listRes.status, 0, `tool list failed: ${listRes.stderr}`);
    const listJson = JSON.parse(listRes.stdout) as {
      tools: Array<{ name: string; kind: string; available: boolean }>;
    };
    const dataTools = listJson.tools.filter((t) => t.kind === "data");
    const availData = dataTools.filter((t) => t.available);
    const unavailData = dataTools
      .filter((t) => !t.available)
      .map((t) => t.name)
      .sort();
    const availCompute = listJson.tools.filter((t) => t.kind === "compute" && t.available);
    const hasEvidence = listJson.tools.some((t) => t.name === "evidence" && t.available);

    assert.equal(dataTools.length, 19, `expected 19 data tools, got ${dataTools.length}`);
    assert.equal(availData.length, 17, `expected 17 available data tools, got ${availData.length}`);
    assert.deepEqual(unavailData, ["screen", "tauric_view"]);
    assert.equal(availCompute.length, 8, `expected 8 available compute tools, got ${availCompute.length}`);
    assert.equal(hasEvidence, true, "expected evidence tool available");
    console.log("  [PASS] tool list --json: 17/19 data + 8 compute + evidence available with zero keys");

    // 2. Live keyless smoke calls in a shared --workspace
    const ws = join(root, "ws-live-phase2");

    // 2a. AAPL profile (e1) + SEC annual cash_flow (e2) -> dcf referencing e1 & e2 (e3)
    const prof = callTool(ws, home, "profile", { symbol: "AAPL" });
    assert.ok(prof.ok, `AAPL profile failed: ${prof.raw.stdout} ${prof.raw.stderr}`);
    assert.equal(prof.evidenceId, "e1");
    const facts = (prof.payload?.facts ?? {}) as Record<string, unknown>;
    assert.equal(typeof facts.market_cap, "number", "AAPL profile must include numeric market_cap");
    assert.equal(typeof facts.total_debt, "number", "AAPL profile must include numeric total_debt");
    assert.equal(typeof facts.total_cash, "number", "AAPL profile must include numeric total_cash");
    console.log("  [PASS] live: Yahoo profile (AAPL -> e1)");

    const cf = callTool(ws, home, "statements", {
      symbol: "AAPL",
      statement: "cash_flow",
      period_type: "annual",
      periods: 2,
    });
    assert.ok(cf.ok, `AAPL SEC cash_flow failed: ${cf.raw.stdout} ${cf.raw.stderr}`);
    assert.equal(cf.evidenceId, "e2");
    console.log("  [PASS] live: SEC EDGAR annual cash_flow (AAPL -> e2)");

    const dcf = callTool(ws, home, "dcf", {
      profile: { $ref: "e1" },
      cash_flow: { $ref: "e2" },
      stages: [{ years: 5, growth_pct: 8 }],
      terminal_growth_pct: 3,
      discount: { rate_pct: 9 },
    });
    assert.ok(dcf.ok, `AAPL dcf($ref e1, e2) failed: ${dcf.raw.stdout} ${dcf.raw.stderr}`);
    assert.ok(dcf.output?.includes("equity value"), "dcf output should contain equity value");
    console.log("  [PASS] live: dcf referencing Yahoo profile (e1) + SEC cash_flow (e2)");

    // 2b. AAPL estimates
    const est = callTool(ws, home, "estimates", { symbol: "AAPL" });
    assert.ok(est.ok, `AAPL estimates failed: ${est.raw.stdout} ${est.raw.stderr}`);
    assert.ok(est.payload?.analyst !== null, "estimates should include analyst section");
    console.log("  [PASS] live: Yahoo estimates (AAPL)");

    // 2c. comps (AAPL vs MSFT, GOOG, META)
    const comps = callTool(ws, home, "comps", { symbol: "AAPL", peers: ["MSFT", "GOOG", "META"] });
    assert.ok(comps.ok, `AAPL comps failed: ${comps.raw.stdout} ${comps.raw.stderr}`);
    console.log("  [PASS] live: Yahoo comps (AAPL vs MSFT, GOOG, META)");

    // 2d. SEC filings + filing_section (risk_factors)
    const filings = callTool(ws, home, "filings", { symbol: "AAPL", forms: ["10-K"], limit: 2 });
    assert.ok(filings.ok, `AAPL SEC filings failed: ${filings.raw.stdout} ${filings.raw.stderr}`);
    const filingRows = (filings.payload?.filings ?? []) as Array<{ accession: string }>;
    assert.ok(filingRows.length >= 1, "expected at least one AAPL 10-K filing");
    const accession = filingRows[0]?.accession as string;

    const section = callTool(ws, home, "filing_section", {
      symbol: "AAPL",
      accession,
      section: "risk_factors",
    });
    assert.ok(section.ok, `AAPL SEC filing_section failed: ${section.raw.stdout} ${section.raw.stderr}`);
    assert.ok(
      typeof section.payload?.text === "string" && (section.payload.text as string).length > 500,
      "expected non-trivial risk_factors text from AAPL 10-K",
    );
    console.log(`  [PASS] live: SEC EDGAR filings + filing_section (AAPL ${accession} risk_factors)`);

    // 2e. technicals
    const tech = callTool(ws, home, "technicals", { symbol: "AAPL" });
    assert.ok(tech.ok, `AAPL technicals failed: ${tech.raw.stdout} ${tech.raw.stderr}`);
    assert.equal(typeof tech.payload?.rsi, "number", "expected numeric RSI");
    assert.equal(typeof tech.payload?.sma_50, "number", "expected numeric SMA 50");
    assert.equal(typeof tech.payload?.sma_200, "number", "expected numeric SMA 200");
    console.log("  [PASS] live: Yahoo technicals (AAPL)");

    // 2f. ownership (insider + institutional)
    const insider = callTool(ws, home, "ownership", { symbol: "AAPL", view: "insider", limit: 5 });
    assert.ok(insider.ok, `AAPL ownership insider failed: ${insider.raw.stdout} ${insider.raw.stderr}`);
    const inst = callTool(ws, home, "ownership", { symbol: "AAPL", view: "institutional", limit: 5 });
    assert.ok(inst.ok, `AAPL ownership institutional failed: ${inst.raw.stdout} ${inst.raw.stderr}`);
    console.log("  [PASS] live: Yahoo ownership (AAPL insider + institutional)");

    // 2g. corporate_actions
    const ca = callTool(ws, home, "corporate_actions", { symbol: "AAPL" });
    assert.ok(ca.ok, `AAPL corporate_actions failed: ${ca.raw.stdout} ${ca.raw.stderr}`);
    const actions = (ca.payload?.actions ?? []) as Array<unknown>;
    assert.ok(actions.length > 0, "expected AAPL splits/dividends");
    console.log("  [PASS] live: Yahoo corporate_actions (AAPL)");

    // 2h. news
    const news = callTool(ws, home, "news", { symbol: "AAPL", limit: 5 });
    assert.ok(news.ok, `AAPL news failed: ${news.raw.stdout} ${news.raw.stderr}`);
    const articles = (news.payload?.articles ?? []) as Array<unknown>;
    assert.ok(articles.length > 0, "expected AAPL news articles");
    console.log("  [PASS] live: Yahoo news (AAPL)");

    // 2i. FRED macro_series (DTB3)
    const fred = callTool(ws, home, "macro_series", { series: "DTB3", periods: 5 });
    assert.ok(fred.ok, `FRED macro_series DTB3 failed: ${fred.raw.stdout} ${fred.raw.stderr}`);
    const periods = (fred.payload?.periods ?? []) as Array<{ value: number | null }>;
    assert.ok(periods.length > 0, "expected DTB3 observations from FRED");
    assert.equal(typeof periods.at(-1)?.value, "number", "expected numeric latest DTB3 yield");
    console.log("  [PASS] live: FRED macro_series (DTB3)");

    // 2j. markets (sectors & yield_curve)
    const sectors = callTool(ws, home, "markets", { view: "sectors" });
    assert.ok(sectors.ok, `markets sectors failed: ${sectors.raw.stdout} ${sectors.raw.stderr}`);
    assert.ok(((sectors.payload?.rows ?? []) as Array<unknown>).length >= 5, "expected sector ETF rows");

    const yc = callTool(ws, home, "markets", { view: "yield_curve" });
    assert.ok(yc.ok, `markets yield_curve failed: ${yc.raw.stdout} ${yc.raw.stderr}`);
    assert.ok(((yc.payload?.rows ?? []) as Array<unknown>).length >= 3, "expected yield curve points");
    console.log("  [PASS] live: Yahoo markets (sectors & yield_curve)");

    console.log("ALL ORCA PHASE 2 CHECKS PASSED.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

await main();
