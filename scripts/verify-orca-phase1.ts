// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Automated verification for Orca Phase 1 (`sanitize`, `tool`, `mcp`, workspace EvidenceStore).
 * Exercises the compiled `dist-bin/tradingagents` binary with an empty TRADINGAGENTS_HOME.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BIN = resolve(process.argv[2] ?? "dist-bin/tradingagents");

type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
};

function runBin(args: string[], home: string, input?: string): RunResult {
  const result = spawnSync(BIN, args, {
    encoding: "utf8",
    input,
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

function generateDates(count: number): string[] {
  const dates: string[] = [];
  const start = new Date("2025-01-02T00:00:00Z");
  for (let i = 0; dates.length < count; i++) {
    const d = new Date(start.getTime() + i * 86_400_000);
    const day = d.getUTCDay();
    if (day === 0 || day === 6) continue;
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

async function main(): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), "ta-orca-phase1-"));
  const home = join(root, "home");
  await fs.mkdir(home, { recursive: true });

  try {
    console.log(`Verifying binary: ${BIN}`);

    // 1. Sanitize tests
    const badCases: Array<{ name: string; content: string; secret: string; ext: string }> = [
      {
        name: "IBKR account ID",
        content: JSON.stringify({ holdings: [{ symbol: "AAPL", weight: 1, note: "acct U1234567" }] }),
        secret: "U1234567",
        ext: ".json",
      },
      {
        name: "sensitive field netLiquidation",
        content: JSON.stringify({ netLiquidation: 100000, holdings: [{ symbol: "AAPL", weight: 1 }] }),
        secret: "100000",
        ext: ".json",
      },
      {
        name: "raw currency amount $50,000",
        content: "Holdings summary: AAPL position worth $50,000 in portfolio.",
        secret: "$50,000",
        ext: ".md",
      },
      {
        name: "secret token sk-testtoken12345",
        content: "Authorization: sk-testtoken12345",
        secret: "sk-testtoken12345",
        ext: ".txt",
      },
    ];

    for (const [idx, testCase] of badCases.entries()) {
      const file = join(root, `bad-${idx}${testCase.ext}`);
      await fs.writeFile(file, testCase.content, "utf8");
      const res = runBin(["sanitize", file], home);
      assert.equal(res.status, 2, `sanitize should reject ${testCase.name} with exit 2`);
      assert.ok(
        !res.stderr.includes(testCase.secret) && !res.stdout.includes(testCase.secret),
        `sanitize must not echo sensitive value for ${testCase.name}`,
      );
    }

    const validPortfolioFile = join(root, "portfolio.json");
    await fs.writeFile(
      validPortfolioFile,
      JSON.stringify({
        benchmark: "SPY",
        asOf: "2026-12-05",
        holdings: [
          { symbol: "AAPL", weight: 60 },
          { symbol: "MSFT", weight: 40 },
        ],
        notes: ["Core US large-cap sleeves"],
      }),
      "utf8",
    );
    const validSanitize = runBin(["sanitize", validPortfolioFile, "--json"], home);
    assert.equal(validSanitize.status, 0, `valid sanitize failed: ${validSanitize.stderr}`);
    const sanitizedJson = JSON.parse(validSanitize.stdout) as {
      ok: boolean;
      kind: string;
      portfolio: { holdings: Array<{ symbol: string; weight: number }> };
    };
    assert.equal(sanitizedJson.ok, true);
    assert.equal(sanitizedJson.kind, "portfolio");
    const weightSum = sanitizedJson.portfolio.holdings.reduce((s, h) => s + h.weight, 0);
    assert.ok(Math.abs(weightSum - 1) < 1e-9, `weights must sum to 1, got ${weightSum}`);
    console.log("  [PASS] sanitize (rejections + normalization)");

    // 2. tool list & tool schema with zero keys
    const listRes = runBin(["tool", "list", "--json"], home);
    assert.equal(listRes.status, 0, `tool list failed: ${listRes.stderr}`);
    const listJson = JSON.parse(listRes.stdout) as {
      tools: Array<{ name: string; kind: string; available: boolean }>;
    };
    const dataCount = listJson.tools.filter((t) => t.kind === "data").length;
    const computeCount = listJson.tools.filter((t) => t.kind === "compute").length;
    const hasEvidence = listJson.tools.some((t) => t.name === "evidence" && t.kind === "control");
    assert.equal(dataCount, 19, `expected 19 data tools, got ${dataCount}`);
    assert.equal(computeCount, 8, `expected 8 compute tools, got ${computeCount}`);
    assert.equal(hasEvidence, true, "expected evidence tool");

    const schemaRes = runBin(["tool", "schema", "portfolio_risk", "--json"], home);
    assert.equal(schemaRes.status, 0, `tool schema failed: ${schemaRes.stderr}`);
    const schemaJson = JSON.parse(schemaRes.stdout) as {
      name: string;
      kind: string;
      available: boolean;
      inputSchema: { properties?: Record<string, unknown> };
    };
    assert.equal(schemaJson.name, "portfolio_risk");
    assert.equal(schemaJson.kind, "compute");
    assert.equal(schemaJson.available, true);
    assert.ok(schemaJson.inputSchema.properties?.holdings, "portfolio_risk schema must include holdings");

    const unknownSchemaRes = runBin(["tool", "schema", "no_such_tool"], home);
    assert.equal(unknownSchemaRes.status, 2, "unknown tool schema must exit 2");
    console.log("  [PASS] tool list & tool schema (zero keys)");

    // 3. Offline multi-step --workspace chain proving $ref across separate CLI invocations
    const offlineWs = join(root, "ws-offline");
    const calc1 = runBin(
      [
        "tool",
        "call",
        "calc",
        "--workspace",
        offlineWs,
        "--json",
        "--args",
        JSON.stringify({ expression: "100 * 1.05" }),
      ],
      home,
    );
    assert.equal(calc1.status, 0, `calc1 failed: ${calc1.stderr}`);
    const calc1Json = JSON.parse(calc1.stdout) as {
      ok: boolean;
      evidenceId: string;
      payload: { value: number };
    };
    assert.equal(calc1Json.ok, true);
    assert.equal(calc1Json.evidenceId, "e1");
    assert.equal(calc1Json.payload.value, 105);

    const calc2 = runBin(
      [
        "tool",
        "call",
        "calc",
        "--workspace",
        offlineWs,
        "--json",
        "--args",
        JSON.stringify({ expression: "a * 2", values: { a: { $ref: "e1", path: "value" } } }),
      ],
      home,
    );
    assert.equal(calc2.status, 0, `calc2 failed: ${calc2.stderr} ${calc2.stdout}`);
    const calc2Json = JSON.parse(calc2.stdout) as {
      ok: boolean;
      evidenceId: string;
      payload: { value: number };
    };
    assert.equal(calc2Json.ok, true);
    assert.equal(calc2Json.evidenceId, "e2");
    assert.equal(calc2Json.payload.value, 210);

    const evLookup = runBin(
      [
        "tool",
        "call",
        "evidence",
        "--workspace",
        offlineWs,
        "--json",
        "--args",
        JSON.stringify({ id: "e1" }),
      ],
      home,
    );
    assert.equal(evLookup.status, 0, `evidence lookup failed: ${evLookup.stderr}`);
    const evJson = JSON.parse(evLookup.stdout) as { ok: boolean; evidenceId: string };
    assert.equal(evJson.ok, true);
    assert.equal(evJson.evidenceId, "e1");

    // Offline portfolio_risk with explicit synthetic daily series
    const dates = generateDates(45);
    const closesA = dates.map((_, i) => Number((100 + i * 0.4 + Math.sin(i / 3) * 2).toFixed(4)));
    const closesB = dates.map((_, i) => Number((50 + i * 0.15 + Math.cos(i / 4) * 1.5).toFixed(4)));
    const portRes = runBin(
      [
        "tool",
        "call",
        "portfolio_risk",
        "--workspace",
        offlineWs,
        "--json",
        "--args",
        JSON.stringify({
          holdings: [
            { series: { label: "SYN_A", dates, values: closesA }, weight: 0.6 },
            { series: { label: "SYN_B", dates, values: closesB }, weight: 0.4 },
          ],
        }),
      ],
      home,
    );
    assert.equal(portRes.status, 0, `offline portfolio_risk failed: ${portRes.stderr} ${portRes.stdout}`);
    const portJson = JSON.parse(portRes.stdout) as { ok: boolean; evidenceId: string; output: string };
    assert.equal(portJson.ok, true);
    assert.equal(portJson.evidenceId, "e3");
    assert.ok(portJson.output.includes("correlation of daily returns"), "expected correlation output");

    const offlineSources = runBin(["tool", "sources", "--workspace", offlineWs, "--json"], home);
    assert.equal(offlineSources.status, 0, `tool sources failed: ${offlineSources.stderr}`);
    const offlineSourcesJson = JSON.parse(offlineSources.stdout) as {
      sources: Array<{ id: string; citation: string }>;
    };
    assert.equal(offlineSourcesJson.sources.length, 3);
    assert.deepEqual(
      offlineSourcesJson.sources.map((s) => s.id),
      ["e1", "e2", "e3"],
    );

    if (process.platform !== "win32") {
      const dirMode = (await fs.stat(offlineWs)).mode & 0o777;
      const logMode = (await fs.stat(join(offlineWs, "evidence.jsonl"))).mode & 0o777;
      assert.equal(dirMode, 0o700, `workspace dir mode should be 0700, got ${dirMode.toString(8)}`);
      assert.equal(logMode, 0o600, `evidence.jsonl mode should be 0600, got ${logMode.toString(8)}`);
    }
    console.log("  [PASS] offline --workspace $ref chain + permissions + sources");

    // 4. Live Yahoo price_history -> portfolio_risk -> tool sources
    const liveWs = join(root, "ws-live");
    const phAapl = runBin(
      [
        "tool",
        "call",
        "price_history",
        "--workspace",
        liveWs,
        "--json",
        "--args",
        JSON.stringify({ symbol: "AAPL", period: "1y" }),
      ],
      home,
    );
    if (phAapl.status !== 0) {
      console.log(
        `  [SKIP] live Yahoo chain (offline/unreachable): ${phAapl.stdout.trim() || phAapl.stderr.trim()}`,
      );
    } else {
      const phMsft = runBin(
        [
          "tool",
          "call",
          "price_history",
          "--workspace",
          liveWs,
          "--json",
          "--args",
          JSON.stringify({ symbol: "MSFT", period: "1y" }),
        ],
        home,
      );
      const phSpy = runBin(
        [
          "tool",
          "call",
          "price_history",
          "--workspace",
          liveWs,
          "--json",
          "--args",
          JSON.stringify({ symbol: "SPY", period: "1y" }),
        ],
        home,
      );
      assert.equal(phMsft.status, 0, `MSFT price_history failed: ${phMsft.stdout} ${phMsft.stderr}`);
      assert.equal(phSpy.status, 0, `SPY price_history failed: ${phSpy.stdout} ${phSpy.stderr}`);

      // Verify local_only payloads were persisted to payloads/e1.json..e3.json
      for (const id of ["e1", "e2", "e3"]) {
        const stat = await fs.stat(join(liveWs, "payloads", `${id}.json`));
        assert.ok(stat.size > 0, `expected persisted payload for ${id}`);
      }

      const livePort = runBin(
        [
          "tool",
          "call",
          "portfolio_risk",
          "--workspace",
          liveWs,
          "--json",
          "--args",
          JSON.stringify({
            holdings: [
              { series: { $ref: "e1" }, weight: 0.6 },
              { series: { $ref: "e2" }, weight: 0.4 },
            ],
            benchmark: { $ref: "e3" },
          }),
        ],
        home,
      );
      assert.equal(livePort.status, 0, `live portfolio_risk failed: ${livePort.stdout} ${livePort.stderr}`);
      const livePortJson = JSON.parse(livePort.stdout) as {
        ok: boolean;
        evidenceId: string;
        output: string;
        payload: {
          portfolio: {
            holdings: Array<{ variance_share_pct: number | null }>;
            correlation: { matrix: number[][] };
            risk: { var_95_1d_pct?: number | null };
          };
        };
      };
      assert.equal(livePortJson.ok, true);
      assert.equal(livePortJson.evidenceId, "e4");
      assert.ok(livePortJson.output.includes("share of the portfolio's variance"));
      assert.ok(livePortJson.output.includes("correlation of daily returns"));
      assert.ok(livePortJson.output.includes("VaR"));

      const liveSources = runBin(["tool", "sources", "--workspace", liveWs], home);
      assert.equal(liveSources.status, 0);
      assert.ok(
        liveSources.stdout.includes("price_history") && liveSources.stdout.includes("portfolio_risk"),
      );
      console.log("  [PASS] live Yahoo AAPL/MSFT/SPY -> portfolio_risk ($ref) -> tool sources");
    }

    // 5. MCP stdio session
    const mcpWs = join(root, "ws-mcp");
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "calc", arguments: { expression: "21 * 2" } },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "calc",
          arguments: { expression: "x + 8", values: { x: { $ref: "e1", path: "value" } } },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "orca_sanitize_portfolio",
          arguments: {
            portfolio: {
              benchmark: "SPY",
              holdings: [
                { symbol: "AAPL", weight: 70 },
                { symbol: "MSFT", weight: 30 },
              ],
            },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "orca_sanitize_portfolio",
          arguments: { content: "Account U1234567 balance $50,000" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "orca_list_sources", arguments: {} },
      },
    ];
    const mcpRes = runBin(
      ["mcp", "--workspace", mcpWs],
      home,
      `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
    assert.equal(mcpRes.status, 0, `mcp exited with ${mcpRes.status}: ${mcpRes.stderr}`);
    const lines = mcpRes.stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 8, `expected 8 JSON-RPC responses, got ${lines.length}`);
    const responses = lines.map(
      (line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> },
    );

    const initResp = responses.find((r) => r.id === 1)?.result as {
      serverInfo?: { name?: string };
      capabilities?: { tools?: unknown };
    };
    assert.equal(initResp?.serverInfo?.name, "tradingagents");
    assert.ok(initResp?.capabilities?.tools);

    const listToolsResp = responses.find((r) => r.id === 3)?.result as {
      tools?: Array<{ name: string }>;
    };
    const mcpToolNames = new Set((listToolsResp?.tools ?? []).map((t) => t.name));
    assert.ok(mcpToolNames.has("calc"));
    assert.ok(mcpToolNames.has("portfolio_risk"));
    assert.ok(mcpToolNames.has("evidence"));
    assert.ok(mcpToolNames.has("orca_list_sources"));
    assert.ok(mcpToolNames.has("orca_sanitize_portfolio"));

    const calcResp1 = responses.find((r) => r.id === 4)?.result as {
      structuredContent?: { ok?: boolean; evidenceId?: string; payload?: { value?: number } };
    };
    assert.equal(calcResp1?.structuredContent?.ok, true);
    assert.equal(calcResp1?.structuredContent?.evidenceId, "e1");
    assert.equal(calcResp1?.structuredContent?.payload?.value, 42);

    const calcResp2 = responses.find((r) => r.id === 5)?.result as {
      structuredContent?: { ok?: boolean; evidenceId?: string; payload?: { value?: number } };
    };
    assert.equal(calcResp2?.structuredContent?.ok, true);
    assert.equal(calcResp2?.structuredContent?.evidenceId, "e2");
    assert.equal(calcResp2?.structuredContent?.payload?.value, 50);

    const sanitizeOkResp = responses.find((r) => r.id === 6)?.result as {
      isError?: boolean;
      structuredContent?: { ok?: boolean };
    };
    assert.ok(!sanitizeOkResp?.isError);
    assert.equal(sanitizeOkResp?.structuredContent?.ok, true);

    const sanitizeBadResp = responses.find((r) => r.id === 7)?.result as {
      isError?: boolean;
      content?: Array<{ text: string }>;
    };
    assert.equal(sanitizeBadResp?.isError, true);
    const badText = sanitizeBadResp?.content?.[0]?.text ?? "";
    assert.ok(!badText.includes("U1234567") && !badText.includes("$50,000"));

    const sourcesResp = responses.find((r) => r.id === 8)?.result as {
      structuredContent?: { sources?: Array<{ id: string }> };
    };
    assert.deepEqual(
      (sourcesResp?.structuredContent?.sources ?? []).map((s) => s.id),
      ["e1", "e2"],
    );
    console.log("  [PASS] mcp stdio session (initialize, tools/list, tools/call, $ref, sanitize, sources)");
    console.log("ALL ORCA PHASE 1 CHECKS PASSED.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

await main();
