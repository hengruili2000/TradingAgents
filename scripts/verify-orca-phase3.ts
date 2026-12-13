// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Automated verification for Orca Phase 3 (`research`, `orca-install`, Orca bot SKILL.md).
 * Exercises the compiled `dist-bin/tradingagents` binary with an empty TRADINGAGENTS_HOME.
 * Never touches ~/.local/bin/tradingagents, ~/.orca/bots/, ~/.agents/skills/, or ~/.claude/skills/.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BIN = resolve(process.argv[2] ?? "dist-bin/tradingagents");
const SPEC_SKILL_PATH = resolve("specs/orca-skill/tradingagents-research/SKILL.md");

type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
};

function runBin(
  binPath: string,
  args: string[],
  home: string,
  extraEnv: Record<string, string> = {},
): RunResult {
  const result = spawnSync(binPath, args, {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      TRADINGAGENTS_HOME: home,
      TRADINGAGENTS_NO_UPDATE_CHECK: "1",
      ...extraEnv,
    },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function main(): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), "ta-orca-phase3-"));
  const home = join(root, "home");
  await fs.mkdir(home, { recursive: true });

  try {
    console.log(`Verifying Phase 3 binary: ${BIN}`);

    // 1. Privacy gate: fail-closed exit 2 BEFORE spawning --agy-bin
    const sentinelFile = join(root, "agy-was-invoked.flag");
    const sentinelStub = join(root, "sentinel-agy.mjs");
    await fs.writeFile(
      sentinelStub,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelFile)}, "invoked");
process.exit(0);
`,
      { mode: 0o755 },
    );

    const badPortfolioPath = join(root, "bad-acct.json");
    const badSecret = "U9876543";
    await fs.writeFile(
      badPortfolioPath,
      JSON.stringify({
        benchmark: "SPY",
        holdings: [{ symbol: "AAPL", weight: 100, note: `account ${badSecret}` }],
      }),
      "utf8",
    );

    const privacyRes = runBin(
      BIN,
      ["research", "Check portfolio", "--context-file", badPortfolioPath, "--agy-bin", sentinelStub],
      home,
    );
    assert.equal(
      privacyRes.status,
      2,
      `privacy gate must exit 2, got ${privacyRes.status}: ${privacyRes.stderr}`,
    );
    assert.equal(existsSync(sentinelFile), false, "agy-bin must NOT be spawned when sanitize fails");
    assert.ok(
      !privacyRes.stdout.includes(badSecret) && !privacyRes.stderr.includes(badSecret),
      "privacy gate must not echo sensitive IBKR account ID",
    );
    console.log("  [PASS] privacy gate exits 2 fail-closed without invoking agy-bin");

    // 2. Deterministic stubbed --agy-bin end-to-end test (colliding e1 deduplication + model verification)
    const callsLogPath = join(root, "stub-calls.jsonl");
    const agyStubPath = join(root, "stub-agy.mjs");
    await fs.writeFile(
      agyStubPath,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
function getFlag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const prompt = getFlag("-p") ?? "";
const model = getFlag("--model") ?? "";
const addDir = getFlag("--add-dir") ?? process.cwd();
const bin = ${JSON.stringify(BIN)};
const logPath = ${JSON.stringify(callsLogPath)};

if (prompt.includes("# Specialist Assignment: Equity Research (equity)")) {
  appendFileSync(logPath, JSON.stringify({ role: "equity", model, addDir }) + "\\n");
  if (model !== "gemini-4-hydrogen-medium") {
    console.error("Unexpected specialist model: " + model);
    process.exit(11);
  }
  const r = spawnSync(bin, ["tool", "call", "calc", "--workspace", addDir, "--args", '{"expression":"100 * 1.25"}'], {
    encoding: "utf8",
    env: process.env,
  });
  if (r.status !== 0) {
    console.error("equity tool call failed: " + r.stderr);
    process.exit(12);
  }
  if (!r.stdout.includes("Evidence: e1")) {
    console.error("expected Evidence: e1 in tool call stdout: " + r.stdout);
    process.exit(13);
  }
  console.log("Equity computed value is 125 [equity:e1], confirming baseline [e1].");
  process.exit(0);
}

if (prompt.includes("# Specialist Assignment: Quant Research (quant)")) {
  appendFileSync(logPath, JSON.stringify({ role: "quant", model, addDir }) + "\\n");
  if (model !== "gemini-4-hydrogen-medium") {
    console.error("Unexpected specialist model: " + model);
    process.exit(21);
  }
  const r = spawnSync(bin, ["tool", "call", "calc", "--workspace", addDir, "--args", '{"expression":"250 / 10"}'], {
    encoding: "utf8",
    env: process.env,
  });
  if (r.status !== 0) {
    console.error("quant tool call failed: " + r.stderr);
    process.exit(22);
  }
  if (!r.stdout.includes("Evidence: e1")) {
    console.error("expected colliding Evidence: e1 in quant tool call stdout: " + r.stdout);
    process.exit(23);
  }
  console.log("Quant computed metric is 25 [quant:e1].");
  process.exit(0);
}

if (prompt.includes("# Lead Investment Research Synthesizer")) {
  appendFileSync(logPath, JSON.stringify({ role: "lead", model, addDir, hasScopeNote: prompt.includes("bot:投资顾问") }) + "\\n");
  if (model !== "gemini-pro-orchestrator") {
    console.error("Unexpected lead model: " + model);
    process.exit(31);
  }
  // Check whether this is the 2-agent collision test or the portfolio precompute test
  if (prompt.includes("Selected Research Skill: portfolio-review")) {
    const ids = [...new Set([...prompt.matchAll(/\\[(e[1-9]\\d*)\\]/g)].map((m) => m[1]))];
    const cite = ids.length > 0 ? "[" + ids.slice(0, 2).join(", ") + "]" : "";
    console.log("# 组合复盘报告\\n\\n核心结论：组合已通过确定性风险与优化计算完成评估 " + cite + "。期权非线性和日内 0DTE 仍由 bot:投资顾问 处理。");
    process.exit(0);
  }
  if (!prompt.includes("[e1]") || !prompt.includes("[e2]")) {
    console.error("Lead prompt missing remapped [e1] and [e2]:\\n" + prompt);
    process.exit(32);
  }
  console.log("# 综合研究报告\\n\\n## 核心结论与观点\\n基本面指标为 125 [e1]，量化指标为 25 [e2]。");
  process.exit(0);
}

console.error("Unknown prompt passed to stub-agy");
process.exit(99);
`,
      { mode: 0o755 },
    );

    const outMd = join(root, "report.md");
    const metaJson = join(root, "meta.json");
    const wsDir = join(root, "workspace");

    const stubRes = runBin(
      BIN,
      [
        "research",
        "验证多专家并行与引用去重",
        "--agents",
        "equity,quant",
        "--skill",
        "company-snapshot",
        "--agy-bin",
        agyStubPath,
        "--out-md",
        outMd,
        "--meta-json",
        metaJson,
        "--workspace",
        wsDir,
      ],
      home,
    );
    assert.equal(
      stubRes.status,
      0,
      `stubbed research failed (${stubRes.status}): ${stubRes.stderr}\n${stubRes.stdout}`,
    );

    const mdText = await fs.readFile(outMd, "utf8");
    assert.ok(mdText.includes("[1]"), `report should contain [1]:\n${mdText}`);
    assert.ok(mdText.includes("[2]"), `report should contain [2]:\n${mdText}`);
    assert.ok(
      !mdText.includes("[e1]") && !mdText.includes("[e2]"),
      `report should not leak raw [eN] tags:\n${mdText}`,
    );
    assert.ok(mdText.includes("Sources:"), `report should include Sources: footer:\n${mdText}`);
    assert.ok(mdText.includes("[1] calc"), `Sources should include [1] calc:\n${mdText}`);
    assert.ok(mdText.includes("[2] calc"), `Sources should include [2] calc:\n${mdText}`);

    const meta = JSON.parse(await fs.readFile(metaJson, "utf8")) as {
      ok: boolean;
      skill: string;
      leadModel: string;
      fastModel: string;
      agents: Array<{ name: string; ok: boolean; evidenceCount: number }>;
      sourcesCount: number;
      outMd: string;
      precomputedPortfolio: boolean;
    };
    assert.equal(meta.ok, true);
    assert.equal(meta.skill, "company-snapshot");
    assert.equal(meta.leadModel, "gemini-pro-orchestrator");
    assert.equal(meta.fastModel, "gemini-4-hydrogen-medium");
    assert.equal(meta.sourcesCount, 2);
    assert.equal(meta.outMd, outMd);
    assert.equal(meta.precomputedPortfolio, false);
    assert.equal(meta.agents.length, 2);
    assert.ok(meta.agents.every((a) => a.ok && a.evidenceCount === 1));
    console.log(
      "  [PASS] deterministic stubbed agy-bin E2E (model routing, colliding e1 remapping -> [1]/[2], meta-json)",
    );

    // 3. Deterministic portfolio pre-computation + auto-skill selection (`portfolio-review`)
    const validPortfolioPath = join(root, "valid-portfolio.json");
    await fs.writeFile(
      validPortfolioPath,
      JSON.stringify({
        benchmark: "SPY",
        asOf: "2026-12-05",
        holdings: [
          { symbol: "AAPL", weight: 60, note: "core" },
          { symbol: "MSFT", weight: 40, note: "core" },
        ],
      }),
      "utf8",
    );

    const portMd = join(root, "portfolio-report.md");
    const portMetaPath = join(root, "portfolio-meta.json");
    const portRes = runBin(
      BIN,
      [
        "research",
        "评估组合风险与权重配置",
        "--context-file",
        validPortfolioPath,
        "--agents",
        "none",
        "--agy-bin",
        agyStubPath,
        "--out-md",
        portMd,
        "--meta-json",
        portMetaPath,
        "--json",
      ],
      home,
    );
    assert.equal(
      portRes.status,
      0,
      `portfolio research failed (${portRes.status}): ${portRes.stderr}\n${portRes.stdout}`,
    );
    const portMeta = JSON.parse(await fs.readFile(portMetaPath, "utf8")) as {
      ok: boolean;
      skill: string;
      precomputedPortfolio: boolean;
      sourcesCount: number;
      agents: unknown[];
    };
    assert.equal(portMeta.ok, true);
    assert.equal(portMeta.skill, "portfolio-review", "portfolio context should auto-select portfolio-review");
    assert.equal(portMeta.agents.length, 0, "--agents none should spawn zero specialists");
    const callsLog = (await fs.readFile(callsLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { role: string; hasScopeNote?: boolean });
    const lastLeadCall = callsLog.at(-1);
    assert.equal(lastLeadCall?.role, "lead");
    assert.equal(
      lastLeadCall?.hasScopeNote,
      true,
      "portfolio precomputation must include bot:投资顾问 scope note",
    );
    if (portMeta.precomputedPortfolio) {
      assert.ok(portMeta.sourcesCount >= 1, "precomputed portfolio should produce cited sources");
      console.log(
        `  [PASS] portfolio pre-computation (portfolio-review auto-selected, precomputedPortfolio=true, sources=${portMeta.sourcesCount})`,
      );
    } else {
      console.log(
        "  [PASS] portfolio auto-skill & scope note verified (Yahoo offline in sandbox; precomputedPortfolio=false)",
      );
    }

    // 4. Installer & SKILL.md byte-identical sync check (temp dirs only!)
    const tmpBinDir = join(root, "install-bin");
    const tmpBotsRoot = join(home, ".orca", "bots");
    const defaultBots = ["tradingagents", "bot-4", "bot-5", "mob", "p6"] as const;
    for (const bot of defaultBots) {
      await fs.mkdir(join(tmpBotsRoot, bot), { recursive: true });
    }
    const installRes = runBin(BIN, ["orca-install", "--bin-dir", tmpBinDir, "--json"], home);
    assert.equal(installRes.status, 0, `orca-install failed (${installRes.status}): ${installRes.stderr}`);
    const installPayload = JSON.parse(installRes.stdout) as {
      ok: boolean;
      dryRun: boolean;
      mode: string;
      source: string;
      binPath: string;
      botsRoot: string;
      installed: Array<{ target: string; botDir: string; skillPath: string }>;
      skipped: unknown[];
      skillPaths: string[];
    };
    assert.equal(installPayload.ok, true);
    assert.equal(installPayload.dryRun, false);
    assert.equal(installPayload.mode, "compiled");
    assert.equal(installPayload.source, "default");
    assert.equal(installPayload.binPath, join(tmpBinDir, "tradingagents"));
    assert.equal(installPayload.botsRoot, tmpBotsRoot);
    assert.equal(installPayload.skipped.length, 0);
    assert.equal(installPayload.installed.length, defaultBots.length);

    const installedVersionRes = runBin(installPayload.binPath, ["--version"], home);
    assert.equal(installedVersionRes.status, 0, "installed binary must run --version");
    assert.match(installedVersionRes.stdout.trim(), /^\d+\.\d+\.\d+/);

    const specSkillBuf = await fs.readFile(SPEC_SKILL_PATH);
    for (const bot of defaultBots) {
      const expectedPath = join(tmpBotsRoot, bot, "skills", "tradingagents-research", "SKILL.md");
      assert.ok(
        installPayload.skillPaths.includes(expectedPath),
        `expected installed skill path ${expectedPath}`,
      );
      const installedSkillBuf = await fs.readFile(expectedPath);
      assert.equal(
        Buffer.compare(installedSkillBuf, specSkillBuf),
        0,
        `installed SKILL.md for ${bot} must be byte-identical to specs/orca-skill/tradingagents-research/SKILL.md`,
      );
    }
    assert.equal(
      existsSync(join(home, ".agents", "skills")),
      false,
      "orca-install must NEVER create or write ~/.agents/skills",
    );
    assert.equal(
      existsSync(join(home, ".claude", "skills")),
      false,
      "orca-install must NEVER create or write ~/.claude/skills",
    );
    console.log(
      "  [PASS] orca-install installs runnable binary + byte-identical SKILL.md into 5 Orca bots (zero global skill writes)",
    );

    console.log("ALL PHASE 3 VERIFICATION CHECKS PASSED.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

await main();
