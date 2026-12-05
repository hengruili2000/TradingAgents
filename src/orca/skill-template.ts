// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Embedded copy of the shared Orca skill (`specs/orca-skill/tradingagents-research/SKILL.md`).
 * Kept byte-identical to the spec file so compiled `dist-bin/tradingagents orca-install` works
 * from any working directory without reading external assets.
 */

export const ORCA_SKILL_NAME = "tradingagents-research";

export const ORCA_SKILL_MARKDOWN = `---
name: tradingagents-research
description: Zero-API-key multi-agent US equity, macro, quant, and portfolio research orchestrator and keyless financial data/compute CLI (SEC EDGAR, Yahoo Finance, FRED, Polymarket).
---

# TradingAgents Research Skill

\`tradingagents\` provides institutional-grade, citation-backed US equity, macro, quantitative, and portfolio research with **zero LLM or market-data API keys** required.

## 1. Capabilities Overview

- **4 parallel specialist analysts** orchestrated via Antigravity (\`agy\`):
  - \`equity\`: business fundamentals, SEC EDGAR filings (10-K/10-Q/8-K/XBRL), consensus estimates, valuation multiples, ownership, corporate actions, and news.
  - \`macro\`: US economic series (FRED), Treasury yield curve, credit spreads, volatility, cross-asset markets, and Polymarket event odds.
  - \`quant\`: price history, returns/volatility/drawdowns, correlation/beta, technical indicators, portfolio risk, and portfolio optimization.
  - \`risk\`: downside tail risk (VaR/expected shortfall), drawdown analysis, balance-sheet leverage/liquidity, filing risk factors, and event catalysts.
- **16 built-in research skills**: \`full-analysis\`, \`company-snapshot\`, \`earnings-preview\`, \`earnings-review\`, \`filing-review\`, \`dcf-valuation\`, \`relative-valuation\`, \`scenario-analysis\`, \`macro-outlook\`, \`market-brief\`, \`sector-review\`, \`technical-analysis\`, \`risk-assessment\`, \`portfolio-review\`, \`thesis-review\`, and more.
- **25 keyless US data & deterministic compute tools**: SEC EDGAR, Yahoo Finance, FRED, Polymarket, plus local deterministic math (\`calc\`, \`returns_risk\`, \`beta\`, \`correlation\`, \`indicators\`, \`dcf\`, \`portfolio_risk\`, \`optimize_portfolio\`, \`evidence\`).

## 2. Exact CLI Commands

### Multi-Agent Research Orchestrator

\`\`\`sh
~/.local/bin/tradingagents research "<question>" \\
  [--skill <name>] \\
  [--agents equity,macro,quant,risk|none] \\
  [--context-file <sanitized-portfolio-or-notes>] \\
  [--out-md <report.md>] \\
  [--meta-json <meta.json>] \\
  [--lead-model <id>] \\
  [--fast-model <id>] \\
  [--lang zh|en] \\
  [--timeout <seconds>] \\
  [--workspace <dir>] \\
  [--json]
\`\`\`

- Default models: \`--fast-model gemini-4-hydrogen-medium\` (parallel specialists) and \`--lead-model gemini-pro-orchestrator\` (lead synthesis).
- Default language: \`--lang zh\` (Simplified Chinese institutional report). Pass \`--lang en\` for English.
- Auto-skill selection: when \`--skill\` is omitted, defaults to \`portfolio-review\` if \`--context-file\` is a sanitized portfolio JSON, otherwise \`full-analysis\`.

### Direct Tool & Workspace Evidence Commands

\`\`\`sh
~/.local/bin/tradingagents tool list [--json]
~/.local/bin/tradingagents tool schema <tool-name> [--json]
~/.local/bin/tradingagents tool call <tool-name> --args '<json>' [--workspace <dir>] [--json]
~/.local/bin/tradingagents tool sources [--workspace <dir>] [--json]
~/.local/bin/tradingagents sanitize <file> [--json]
~/.local/bin/tradingagents mcp [--workspace <dir>]
\`\`\`

## 3. Modes & Expected Runtimes

| Mode | Example | Typical Runtime | Execution Guidance |
| --- | --- | --- | --- |
| Single tool call | \`tradingagents tool call quote --args '{"symbol":"AAPL"}'\` | \`0.1–3s\` | Run synchronously. |
| Quick 2-agent snapshot | \`tradingagents research "AAPL 简评" --agents equity,quant --skill company-snapshot --out-md /tmp/aapl.md --meta-json /tmp/aapl.json\` | \`~60–120s\` | Use \`--out-md\` / \`--meta-json\` and sufficient command timeout (\`>=180s\`). |
| Full 4-agent deep dive or portfolio review | \`tradingagents research "NVDA 深度分析" --skill full-analysis --out-md /tmp/nvda.md --meta-json /tmp/nvda.json\` | \`~2–4m\` | Run asynchronously (background task) with \`--out-md\` and \`--meta-json\`, then read the output files on completion. |

## 4. Strict IBKR Privacy Contract

Before calling \`tradingagents research --context-file <path>\`, you **MUST** strip all account and dollar-level data. Pass **ONLY** anonymized ticker symbols and dimensionless weights (percentages or fractions):

\`\`\`json
{
  "benchmark": "SPY",
  "asOf": "2026-12-05",
  "holdings": [
    { "symbol": "AAPL", "weight": 30, "note": "core long" },
    { "symbol": "MSFT", "weight": 25 },
    { "symbol": "NVDA", "weight": 20 },
    { "symbol": "QQQ", "weight": 25 }
  ],
  "notes": ["Long-term US equity sleeve"]
}
\`\`\`

**NEVER** pass any of the following in \`--context-file\` or the question prompt:
- IBKR account IDs (\`U...\`, \`DU...\`, \`DF...\`, \`F...\`)
- Dollar net worth, \`netLiquidation\`, cash balances, \`buyingPower\`, \`excessLiquidity\`, realized/unrealized P&L
- Raw currency amounts (\`$100,000\`, \`USD 50000\`, \`CNY 200000\`)
- Trade execution IDs (\`execId\`, \`orderId\`, \`commission\`)
- API keys, bearer tokens, or credentials

This contract is enforced **fail-closed** by \`tradingagents sanitize\` and automatically before any \`agy\` process is spawned in \`tradingagents research\` (exits with code \`2\` on any violation without echoing sensitive values).

## 5. Scope Boundary with \`bot:投资顾问\`

- **TradingAgents owns**: underlying equity/ETF fundamental research, SEC filings (10-K/10-Q/8-K/XBRL), DCF & relative valuation, macro/rates/credit analysis, technicals, and linear daily-return portfolio covariance, volatility, drawdown, 1-day VaR/ES, beta, and long-only weight optimization.
- **\`bot:投资顾问\` owns**: options non-linear Greeks (Delta/Gamma/Vega/Theta), multi-leg spread payoff caps, broker margin cushions, and intraday 0DTE P&L tracking.
- **Strictly read-only**: TradingAgents never places orders, modifies positions, or connects to brokerage execution APIs.
`;
