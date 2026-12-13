// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Unit and CLI integration tests for `tradingagents orca-install`.
 * Uses isolated `mkdtemp` directories exclusively — never touches live `~/.orca/bots`,
 * `~/.local/bin`, `~/.agents/skills`, or `~/.claude/skills`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_ORCA_BOTS,
  ORCA_BOTS_ENV_VAR,
  resolveBotTarget,
  resolveTargetsConfig,
} from "../src/orca/install.ts";

const DIST_CLI = resolve("dist/cli/main.js");
const COMPILED_BIN = resolve("dist-bin/tradingagents");
const SPEC_SKILL_PATH = resolve("specs/orca-skill/tradingagents-research/SKILL.md");

type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
};

type InstallJsonOk = {
  ok: true;
  dryRun: boolean;
  mode: "compiled" | "script";
  binPath: string;
  botsRoot: string;
  source: "cli" | "targets-file" | "env" | "config-file" | "default";
  configPath?: string;
  installed: Array<{ target: string; botDir: string; skillPath: string }>;
  skipped: Array<{ target: string; botDir: string; skillPath: string; reason: string }>;
  skillPaths: string[];
};

type InstallJsonErr = {
  ok: false;
  dryRun: boolean;
  error: string;
  missing?: Array<{ target: string; botDir: string; reason: string }>;
};

function runCli(
  args: string[],
  home: string,
  extraEnv: Record<string, string | undefined> = {},
  executable?: string,
): RunResult {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TRADINGAGENTS_HOME: join(home, ".tauric", "tradingagents"),
    TRADINGAGENTS_NO_UPDATE_CHECK: "1",
  };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  const cmd = executable ?? process.execPath;
  const cmdArgs = executable ? args : [DIST_CLI, ...args];
  const result = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function makeTempHome(prefix: string): Promise<{ root: string; home: string; botsRoot: string }> {
  const root = await fs.mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "home");
  const botsRoot = join(home, ".orca", "bots");
  await fs.mkdir(botsRoot, { recursive: true });
  return { root, home, botsRoot };
}

function assertNoGlobalSkillDirs(home: string): void {
  assert.equal(
    existsSync(join(home, ".agents", "skills")),
    false,
    "must NEVER create or write ~/.agents/skills",
  );
  assert.equal(
    existsSync(join(home, ".claude", "skills")),
    false,
    "must NEVER create or write ~/.claude/skills",
  );
}

async function testDefaultFiveBotsAndWrapper(specSkillBuf: Buffer): Promise<void> {
  const { root, home, botsRoot } = await makeTempHome("ta-install-default-");
  try {
    for (const bot of DEFAULT_ORCA_BOTS) {
      await fs.mkdir(join(botsRoot, bot), { recursive: true });
    }

    const res = runCli(["orca-install", "--json"], home);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}\n${res.stdout}`);
    const payload = JSON.parse(res.stdout) as InstallJsonOk;
    assert.equal(payload.ok, true);
    assert.equal(payload.dryRun, false);
    assert.equal(payload.mode, "script");
    assert.equal(payload.source, "default");
    assert.equal(payload.binPath, join(home, ".local", "bin", "tradingagents"));
    assert.equal(payload.botsRoot, botsRoot);
    assert.equal(payload.skipped.length, 0);
    assert.deepEqual(
      payload.installed.map((i) => i.target),
      [...DEFAULT_ORCA_BOTS],
    );

    for (const bot of DEFAULT_ORCA_BOTS) {
      const skillPath = join(botsRoot, bot, "skills", "tradingagents-research", "SKILL.md");
      const buf = await fs.readFile(skillPath);
      assert.equal(Buffer.compare(buf, specSkillBuf), 0, `SKILL.md mismatch for ${bot}`);
    }

    assertNoGlobalSkillDirs(home);

    // Installed POSIX wrapper in ~/.local/bin/tradingagents must execute cleanly.
    const wrapperRes = spawnSync(payload.binPath, ["--version"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: home, TRADINGAGENTS_NO_UPDATE_CHECK: "1" },
      timeout: 30_000,
    });
    assert.equal(wrapperRes.status, 0, `installed wrapper failed: ${wrapperRes.stderr}`);
    assert.match(wrapperRes.stdout.trim(), /^\d+\.\d+\.\d+/);

    console.log(
      "  [PASS] default 5-bot install + runnable ~/.local/bin/tradingagents wrapper + zero global writes",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testPrecedenceOverrides(): Promise<void> {
  const { root, home, botsRoot } = await makeTempHome("ta-install-precedence-");
  try {
    const customBotDir = join(home, "custom-bots", "alpha");
    const customSkillsDir = join(home, "custom-bots", "beta", "skills");
    for (const dir of [
      join(botsRoot, "tradingagents"),
      join(botsRoot, "bot-4"),
      join(botsRoot, "bot-5"),
      join(botsRoot, "mob"),
      join(botsRoot, "p6"),
      join(botsRoot, "from-botsroot-cfg"),
      join(botsRoot, "from-xdg-cfg"),
      join(botsRoot, "from-env"),
      join(botsRoot, "from-targets-file"),
      join(botsRoot, "from-cli"),
      customBotDir,
      customSkillsDir,
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }

    // 1) <botsRoot>/tradingagents/orca-install.json overrides built-in defaults
    const botsRootCfgPath = join(botsRoot, "tradingagents", "orca-install.json");
    await fs.writeFile(botsRootCfgPath, JSON.stringify({ bots: ["from-botsroot-cfg"] }, null, 2), "utf8");
    const res1 = runCli(["orca-install", "--json"], home);
    assert.equal(res1.status, 0, res1.stderr);
    const p1 = JSON.parse(res1.stdout) as InstallJsonOk;
    assert.equal(p1.source, "config-file");
    assert.equal(p1.configPath, botsRootCfgPath);
    assert.deepEqual(
      p1.installed.map((i) => i.target),
      ["from-botsroot-cfg"],
    );
    assert.equal(existsSync(join(botsRoot, "bot-4", "skills", "tradingagents-research", "SKILL.md")), false);

    // 2) ~/.config/tradingagents/orca-install.json overrides <botsRoot>/tradingagents/orca-install.json
    const xdgCfgPath = join(home, ".config", "tradingagents", "orca-install.json");
    await fs.mkdir(join(home, ".config", "tradingagents"), { recursive: true });
    await fs.writeFile(xdgCfgPath, JSON.stringify({ bots: ["from-xdg-cfg"] }, null, 2), "utf8");
    const res2 = runCli(["orca-install", "--json"], home);
    assert.equal(res2.status, 0, res2.stderr);
    const p2 = JSON.parse(res2.stdout) as InstallJsonOk;
    assert.equal(p2.source, "config-file");
    assert.equal(p2.configPath, xdgCfgPath);
    assert.deepEqual(
      p2.installed.map((i) => i.target),
      ["from-xdg-cfg"],
    );

    // 3) TRADINGAGENTS_ORCA_BOTS overrides persistent config files
    const res3 = runCli(["orca-install", "--json"], home, {
      [ORCA_BOTS_ENV_VAR]: "from-env,~/custom-bots/alpha",
    });
    assert.equal(res3.status, 0, res3.stderr);
    const p3 = JSON.parse(res3.stdout) as InstallJsonOk;
    assert.equal(p3.source, "env");
    assert.deepEqual(p3.skillPaths, [
      join(botsRoot, "from-env", "skills", "tradingagents-research", "SKILL.md"),
      join(customBotDir, "skills", "tradingagents-research", "SKILL.md"),
    ]);

    // 4) --targets-file overrides TRADINGAGENTS_ORCA_BOTS and supports botsRoot
    const altBotsRoot = join(root, "alt-bots");
    await fs.mkdir(join(altBotsRoot, "alt-bot"), { recursive: true });
    const explicitTargetsFile = join(root, "targets.json");
    await fs.writeFile(
      explicitTargetsFile,
      JSON.stringify({ botsRoot: altBotsRoot, bots: ["alt-bot"] }, null, 2),
      "utf8",
    );
    const res4 = runCli(["orca-install", "--targets-file", explicitTargetsFile, "--json"], home, {
      [ORCA_BOTS_ENV_VAR]: "from-env",
    });
    assert.equal(res4.status, 0, res4.stderr);
    const p4 = JSON.parse(res4.stdout) as InstallJsonOk;
    assert.equal(p4.source, "targets-file");
    assert.equal(p4.botsRoot, altBotsRoot);
    assert.equal(p4.configPath, explicitTargetsFile);
    assert.deepEqual(p4.skillPaths, [
      join(altBotsRoot, "alt-bot", "skills", "tradingagents-research", "SKILL.md"),
    ]);

    // 5) --bots overrides --targets-file, env, config, and defaults; supports explicit skills/ path and dedup
    const res5 = runCli(
      [
        "orca-install",
        "--bots",
        `from-cli,${customSkillsDir},${join(botsRoot, "from-cli")}`,
        "--bots-root",
        botsRoot,
        "--targets-file",
        explicitTargetsFile,
        "--json",
      ],
      home,
      { [ORCA_BOTS_ENV_VAR]: "from-env" },
    );
    assert.equal(res5.status, 0, res5.stderr);
    const p5 = JSON.parse(res5.stdout) as InstallJsonOk;
    assert.equal(p5.source, "cli");
    assert.deepEqual(p5.skillPaths, [
      join(botsRoot, "from-cli", "skills", "tradingagents-research", "SKILL.md"),
      join(customSkillsDir, "tradingagents-research", "SKILL.md"),
    ]);

    assertNoGlobalSkillDirs(home);
    console.log(
      "  [PASS] precedence order (--bots > --targets-file > env > ~/.config > botsRoot config > defaults)",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testMissingDirectoriesAndDryRun(): Promise<void> {
  const { root, home, botsRoot } = await makeTempHome("ta-install-missing-");
  try {
    // Only 2 of the 5 default bots exist
    await fs.mkdir(join(botsRoot, "tradingagents"), { recursive: true });
    await fs.mkdir(join(botsRoot, "mob"), { recursive: true });

    // Dry-run must not write binary or skills, but reports planned installed & skipped
    const dryRes = runCli(["orca-install", "--dry-run", "--json"], home);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryPayload = JSON.parse(dryRes.stdout) as InstallJsonOk;
    assert.equal(dryPayload.dryRun, true);
    assert.deepEqual(
      dryPayload.installed.map((i) => i.target),
      ["tradingagents", "mob"],
    );
    assert.deepEqual(
      dryPayload.skipped.map((s) => s.target),
      ["bot-4", "bot-5", "p6"],
    );
    assert.equal(existsSync(dryPayload.binPath), false, "dry-run must not create binary");
    assert.equal(
      existsSync(join(botsRoot, "tradingagents", "skills")),
      false,
      "dry-run must not create skills directory",
    );

    // Real default run skips missing default bots without creating stray fake bot folders
    const defRes = runCli(["orca-install"], home);
    assert.equal(defRes.status, 0, defRes.stderr);
    assert.ok(defRes.stdout.includes("tradingagents"));
    assert.ok(defRes.stdout.includes("mob"));
    assert.ok(defRes.stderr.includes('skipped default bot "bot-4"'));
    assert.ok(defRes.stderr.includes('skipped default bot "bot-5"'));
    assert.ok(defRes.stderr.includes('skipped default bot "p6"'));
    assert.equal(existsSync(join(botsRoot, "bot-4")), false, "must not create missing default bot-4 dir");
    assert.equal(existsSync(join(botsRoot, "bot-5")), false, "must not create missing default bot-5 dir");
    assert.equal(existsSync(join(botsRoot, "p6")), false, "must not create missing default p6 dir");
    assert.equal(
      existsSync(join(botsRoot, "tradingagents", "skills", "tradingagents-research", "SKILL.md")),
      true,
    );
    assert.equal(existsSync(join(botsRoot, "mob", "skills", "tradingagents-research", "SKILL.md")), true);

    // Explicit missing target fails fast before writing anything
    const freshBinDir = join(root, "fresh-bin");
    const explicitMissingRes = runCli(
      ["orca-install", "--bin-dir", freshBinDir, "--bots", "tradingagents,nonexistent-bot", "--json"],
      home,
    );
    assert.equal(explicitMissingRes.status, 1, "missing explicit bot must fail with exit 1");
    const errPayload = JSON.parse(explicitMissingRes.stdout) as InstallJsonErr;
    assert.equal(errPayload.ok, false);
    assert.ok(errPayload.error.includes("nonexistent-bot"));
    assert.equal(errPayload.missing?.length, 1);
    assert.equal(errPayload.missing?.[0]?.target, "nonexistent-bot");
    assert.equal(
      existsSync(freshBinDir),
      false,
      "fail-fast must not write binDir when explicit target is missing",
    );
    assert.equal(existsSync(join(botsRoot, "nonexistent-bot")), false, "must not create fake bot directory");

    assertNoGlobalSkillDirs(home);
    console.log(
      "  [PASS] missing default bots skipped cleanly; explicit missing target fails fast; --dry-run writes nothing",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testTraversalAndGlobalDirectoryGuards(): Promise<void> {
  const { root, home, botsRoot } = await makeTempHome("ta-install-security-");
  try {
    await fs.mkdir(join(home, ".agents", "skills"), { recursive: true });
    await fs.mkdir(join(home, ".claude", "skills"), { recursive: true });

    const invalidInputs = [
      "..",
      "../escape",
      "bot/nested",
      "bot\\nested",
      "bot..name",
      "~otheruser/bot",
      "/tmp/a/../b",
      "~/../escape",
      "./../escape",
      "~/.agents",
      "~/.agents/skills",
      "~/.claude",
      "~/.claude/skills",
      join(home, ".agents", "skills"),
      join(home, ".claude", "skills"),
    ];

    for (const bad of invalidInputs) {
      assert.throws(() => resolveBotTarget(bad, botsRoot, home), `resolveBotTarget must reject "${bad}"`);
      const res = runCli(["orca-install", "--bots", bad, "--json"], home);
      assert.equal(res.status, 1, `CLI must reject --bots "${bad}"`);
      const errPayload = JSON.parse(res.stdout) as InstallJsonErr;
      assert.equal(errPayload.ok, false);
    }

    // Symlink pointing to ~/.agents must also be rejected
    const symlinkBot = join(botsRoot, "symlink-to-agents");
    await fs.symlink(join(home, ".agents"), symlinkBot);
    const symlinkRes = runCli(["orca-install", "--bots", "symlink-to-agents", "--json"], home);
    assert.equal(symlinkRes.status, 1, "symlink pointing to ~/.agents must be rejected");

    // Bot dir whose skills/ subdirectory symlinks to ~/.claude/skills must also be rejected
    const symlinkSkillsBot = join(botsRoot, "symlink-skills-to-claude");
    await fs.mkdir(symlinkSkillsBot, { recursive: true });
    await fs.symlink(join(home, ".claude", "skills"), join(symlinkSkillsBot, "skills"));
    const symlinkSkillsRes = runCli(["orca-install", "--bots", "symlink-skills-to-claude", "--json"], home);
    assert.equal(
      symlinkSkillsRes.status,
      1,
      "bot with skills/ symlinked to ~/.claude/skills must be rejected",
    );

    assert.equal(
      existsSync(join(home, ".agents", "skills", "tradingagents-research")),
      false,
      "must never write into ~/.agents/skills via symlink",
    );
    assert.equal(
      existsSync(join(home, ".claude", "skills", "tradingagents-research")),
      false,
      "must never write into ~/.claude/skills via symlink",
    );

    // Removed legacy --skill-dir flag must be rejected as CLI usage error (exit 2)
    const legacyFlagRes = runCli(["orca-install", "--skill-dir", join(root, "skills")], home);
    assert.equal(legacyFlagRes.status, 2, "removed --skill-dir flag must exit with usage code 2");

    // In-process unit check for resolveTargetsConfig fallback when env is whitespace-only
    const resolved = await resolveTargetsConfig({
      env: { HOME: home, [ORCA_BOTS_ENV_VAR]: "   " },
      homeDir: home,
    });
    assert.equal(resolved.source, "default");
    assert.deepEqual(resolved.rawTargets, [...DEFAULT_ORCA_BOTS]);

    console.log(
      "  [PASS] path traversal, global skill dir guards, symlink guard, and legacy flag removal verified",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testCompiledBinaryIfPresent(specSkillBuf: Buffer): Promise<void> {
  if (!existsSync(COMPILED_BIN)) {
    console.log("  [SKIP] dist-bin/tradingagents not built yet (compiled binary check skipped)");
    return;
  }
  const { root, home, botsRoot } = await makeTempHome("ta-install-compiled-");
  try {
    for (const bot of DEFAULT_ORCA_BOTS) {
      await fs.mkdir(join(botsRoot, bot), { recursive: true });
    }
    const res = runCli(["orca-install", "--json"], home, {}, COMPILED_BIN);
    assert.equal(res.status, 0, `compiled orca-install failed: ${res.stderr}`);
    const payload = JSON.parse(res.stdout) as InstallJsonOk;
    assert.equal(payload.ok, true);
    assert.equal(payload.mode, "compiled");
    assert.equal(payload.installed.length, DEFAULT_ORCA_BOTS.length);
    for (const item of payload.installed) {
      const buf = await fs.readFile(item.skillPath);
      assert.equal(Buffer.compare(buf, specSkillBuf), 0);
    }
    assertNoGlobalSkillDirs(home);
    console.log("  [PASS] compiled dist-bin/tradingagents orca-install verified");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  assert.equal(existsSync(DIST_CLI), true, `Expected built CLI at ${DIST_CLI}; run npm run build first.`);
  const specSkillBuf = await fs.readFile(SPEC_SKILL_PATH);

  console.log("Running orca-install unit & integration tests...");
  await testDefaultFiveBotsAndWrapper(specSkillBuf);
  await testPrecedenceOverrides();
  await testMissingDirectoriesAndDryRun();
  await testTraversalAndGlobalDirectoryGuards();
  await testCompiledBinaryIfPresent(specSkillBuf);
  console.log("ALL ORCA-INSTALL TESTS PASSED.");
}

await main();
