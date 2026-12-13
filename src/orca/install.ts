// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Local installer for Orca integration (`tradingagents orca-install`).
 * Atomically installs the runnable `tradingagents` binary/wrapper into `<binDir>/tradingagents`
 * and writes `tradingagents-research/SKILL.md` ONLY into configured Orca Bot `skills/` directories
 * (never into global `~/.agents/skills` or `~/.claude/skills`).
 */
import { promises as fs, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { toErr, toOut } from "../cli/output.js";
import { APP_NAME, errorText } from "../contracts/index.js";
import { ORCA_SKILL_MARKDOWN, ORCA_SKILL_NAME } from "./skill-template.js";

/** Default Orca bot directory names under `<botsRoot>` (defaults to `~/.orca/bots`). */
export const DEFAULT_ORCA_BOTS = ["tradingagents", "bot-4", "bot-5", "mob", "p6"] as const;

/** Environment variable overriding the comma-separated list of target bots or paths. */
export const ORCA_BOTS_ENV_VAR = "TRADINGAGENTS_ORCA_BOTS";

export type SelfInvocation =
  | { mode: "compiled"; binaryPath: string; shellCommand: string }
  | { mode: "script"; runtimePath: string; scriptPath: string; shellCommand: string };

export type OrcaInstallSource = "cli" | "targets-file" | "env" | "config-file" | "default";

export type OrcaInstallOptions = {
  binDir?: string | undefined;
  bots?: string | undefined;
  botsRoot?: string | undefined;
  targetsFile?: string | undefined;
  dryRun?: boolean | undefined;
  json: boolean;
  /** Optional overrides for isolated tests. */
  env?: NodeJS.ProcessEnv | undefined;
  homeDir?: string | undefined;
};

export type ResolvedTargetsConfig = {
  source: OrcaInstallSource;
  explicit: boolean;
  botsRoot: string;
  configPath?: string | undefined;
  rawTargets: string[];
};

export type ResolvedBotTarget = {
  target: string;
  botDir: string;
  skillDir: string;
  skillPath: string;
  isExplicitPath: boolean;
};

export type InstalledBotTarget = {
  target: string;
  botDir: string;
  skillPath: string;
};

export type SkippedBotTarget = {
  target: string;
  botDir: string;
  skillPath: string;
  reason: string;
};

export type OrcaInstallResult = {
  ok: true;
  dryRun: boolean;
  mode: SelfInvocation["mode"];
  binPath: string;
  botsRoot: string;
  source: OrcaInstallSource;
  configPath?: string | undefined;
  installed: InstalledBotTarget[];
  skipped: SkippedBotTarget[];
  skillPaths: string[];
};

type TargetsJsonConfig = {
  bots: string[];
  botsRoot?: string | undefined;
};

const SAFE_BARE_BOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** POSIX single-quote escaping for safe shell command construction. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Determine how to invoke THIS `tradingagents` CLI from a child shell or wrapper script:
 * compiled Bun single-file executable vs Node/Bun running `dist/cli/main.js`.
 */
export function resolveSelfInvocation(): SelfInvocation {
  const arg1 = process.argv[1];
  const execBase = basename(process.execPath)
    .toLowerCase()
    .replace(/\.exe$/, "");
  const isBunVirtual =
    typeof arg1 === "string" && (arg1.startsWith("/$bunfs/") || arg1.startsWith("B:/~BUN/"));
  const isScriptRuntime = execBase === "node" || execBase === "bun" || execBase === "bunx";

  if (isBunVirtual || !isScriptRuntime) {
    let binaryPath = process.execPath;
    try {
      binaryPath = realpathSync(process.execPath);
    } catch {
      binaryPath = resolve(process.execPath);
    }
    return {
      mode: "compiled",
      binaryPath,
      shellCommand: shellQuote(binaryPath),
    };
  }

  const runtimePath = process.execPath;
  const scriptPath = resolve(arg1 ?? "dist/cli/main.js");
  return {
    mode: "script",
    runtimePath,
    scriptPath,
    shellCommand: `${shellQuote(runtimePath)} ${shellQuote(scriptPath)}`,
  };
}

function resolveEffectiveHome(options: Pick<OrcaInstallOptions, "homeDir" | "env">): string {
  if (options.homeDir !== undefined && options.homeDir.trim() !== "") {
    return resolve(options.homeDir);
  }
  const envHome = options.env?.HOME?.trim();
  if (envHome) return resolve(envHome);
  return resolve(homedir());
}

/** Expand leading `~` or `~/` using the resolved home directory. */
export function expandHomePath(inputPath: string, home: string): string {
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(home, inputPath.slice(2));
  }
  return inputPath;
}

function hasTraversalSegment(rawPath: string): boolean {
  if (rawPath.includes("\0")) return true;
  return rawPath.split(/[/\\]/).includes("..");
}

function isInsideOrEqual(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function forbiddenGlobalSkillDirs(home: string): string[] {
  const dirs = new Set<string>([
    resolve(join(home, ".agents", "skills")),
    resolve(join(home, ".claude", "skills")),
  ]);
  try {
    const realHome = realpathSync(home);
    dirs.add(resolve(join(realHome, ".agents", "skills")));
    dirs.add(resolve(join(realHome, ".claude", "skills")));
  } catch {
    // home may not exist yet in pure unit tests
  }
  return [...dirs];
}

function assertNotGlobalSkillDir(skillDir: string, home: string): void {
  const resolvedSkillDir = resolve(skillDir);
  for (const forbidden of forbiddenGlobalSkillDirs(home)) {
    if (isInsideOrEqual(resolvedSkillDir, forbidden)) {
      throw new Error(
        `Refusing to install skill into global skill directory "${resolvedSkillDir}"; configure Orca bot directories instead.`,
      );
    }
  }
}

function parseCommaSeparatedBots(raw: string, label: string): string[] {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error(`${label} must be a non-empty comma-separated list of bot names or paths.`);
  }
  return parts;
}

function isExplicitPathInput(raw: string): boolean {
  return (
    isAbsolute(raw) ||
    raw === "~" ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\") ||
    raw.startsWith("./") ||
    raw.startsWith(".\\")
  );
}

/** Resolve one bot name or explicit directory path into its validated `SKILL.md` destination. */
export function resolveBotTarget(rawEntry: string, botsRoot: string, home: string): ResolvedBotTarget {
  const trimmed = rawEntry.trim();
  if (!trimmed) {
    throw new Error("Bot target entry must not be empty.");
  }
  if (trimmed.includes("\0")) {
    throw new Error(`Invalid bot target "${trimmed}": null bytes are not allowed.`);
  }

  if (isExplicitPathInput(trimmed)) {
    if (hasTraversalSegment(trimmed)) {
      throw new Error(`Invalid bot target "${trimmed}": path traversal ("..") is not allowed.`);
    }
    const botDir = resolve(expandHomePath(trimmed, home));
    const skillDir = basename(botDir) === "skills" ? botDir : join(botDir, "skills");
    assertNotGlobalSkillDir(skillDir, home);
    return {
      target: trimmed,
      botDir,
      skillDir,
      skillPath: join(skillDir, ORCA_SKILL_NAME, "SKILL.md"),
      isExplicitPath: true,
    };
  }

  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    !SAFE_BARE_BOT_NAME.test(trimmed)
  ) {
    throw new Error(
      `Invalid bot name "${trimmed}": bare bot names must not contain path separators or traversal ("..").`,
    );
  }

  const normalizedRoot = resolve(botsRoot);
  const botDir = resolve(normalizedRoot, trimmed);
  const rel = relative(normalizedRoot, botDir);
  if (rel !== trimmed || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Invalid bot name "${trimmed}": resolved path escapes bots root "${normalizedRoot}".`);
  }

  const skillDir = join(botDir, "skills");
  assertNotGlobalSkillDir(skillDir, home);
  return {
    target: trimmed,
    botDir,
    skillDir,
    skillPath: join(skillDir, ORCA_SKILL_NAME, "SKILL.md"),
    isExplicitPath: false,
  };
}

async function readTargetsConfigFile(filePath: string): Promise<TargetsJsonConfig> {
  let rawText: string;
  try {
    rawText = await fs.readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read targets config "${filePath}": ${errorText(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in targets config "${filePath}": ${errorText(error)}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Targets config "${filePath}" must be a JSON object with a "bots" array.`);
  }

  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.bots) || record.bots.length === 0) {
    throw new Error(`Targets config "${filePath}" must define a non-empty "bots" string array.`);
  }

  const bots: string[] = [];
  for (const item of record.bots) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new Error(`Every entry in "bots" inside "${filePath}" must be a non-empty string.`);
    }
    bots.push(item.trim());
  }

  let botsRoot: string | undefined;
  if (record.botsRoot !== undefined) {
    if (typeof record.botsRoot !== "string" || record.botsRoot.trim() === "") {
      throw new Error(`"botsRoot" inside "${filePath}" must be a non-empty string when provided.`);
    }
    botsRoot = record.botsRoot.trim();
  }

  return {
    bots,
    ...(botsRoot !== undefined ? { botsRoot } : {}),
  };
}

/** Auto-discovered persistent JSON config locations checked when CLI/env overrides are absent. */
export function defaultConfigPaths(home: string, botsRoot: string): string[] {
  return [
    join(home, ".config", "tradingagents", "orca-install.json"),
    join(botsRoot, "tradingagents", "orca-install.json"),
  ];
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * Resolve target bot list and bots root following precedence:
 * 1. CLI flags (`--bots`, `--targets-file`)
 * 2. Environment variable (`TRADINGAGENTS_ORCA_BOTS`)
 * 3. Optional persistent JSON config (`~/.config/tradingagents/orca-install.json` or `<botsRoot>/tradingagents/orca-install.json`)
 * 4. Built-in default list (`["tradingagents", "bot-4", "bot-5", "mob", "p6"]`)
 */
export async function resolveTargetsConfig(
  options: Pick<OrcaInstallOptions, "bots" | "botsRoot" | "targetsFile" | "env" | "homeDir">,
): Promise<ResolvedTargetsConfig> {
  const env = options.env ?? process.env;
  const home = resolveEffectiveHome({ env, homeDir: options.homeDir });
  const defaultRoot = join(home, ".orca", "bots");

  let cliBotsRoot: string | undefined;
  if (options.botsRoot !== undefined) {
    const trimmedRoot = options.botsRoot.trim();
    if (!trimmedRoot) {
      throw new Error("--bots-root must not be empty.");
    }
    cliBotsRoot = resolve(expandHomePath(trimmedRoot, home));
  }
  const initialBotsRoot = cliBotsRoot ?? defaultRoot;

  if (options.bots !== undefined) {
    let botsRoot = initialBotsRoot;
    let configPath: string | undefined;
    if (options.targetsFile !== undefined && cliBotsRoot === undefined) {
      const trimmedFile = options.targetsFile.trim();
      if (!trimmedFile) {
        throw new Error("--targets-file must not be empty.");
      }
      configPath = resolve(expandHomePath(trimmedFile, home));
      const cfg = await readTargetsConfigFile(configPath);
      if (cfg.botsRoot !== undefined) {
        botsRoot = resolve(expandHomePath(cfg.botsRoot, home));
      }
    }
    return {
      source: "cli",
      explicit: true,
      botsRoot,
      ...(configPath !== undefined ? { configPath } : {}),
      rawTargets: parseCommaSeparatedBots(options.bots, "--bots"),
    };
  }

  if (options.targetsFile !== undefined) {
    const trimmedFile = options.targetsFile.trim();
    if (!trimmedFile) {
      throw new Error("--targets-file must not be empty.");
    }
    const configPath = resolve(expandHomePath(trimmedFile, home));
    const cfg = await readTargetsConfigFile(configPath);
    const botsRoot =
      cliBotsRoot ?? (cfg.botsRoot !== undefined ? resolve(expandHomePath(cfg.botsRoot, home)) : defaultRoot);
    return {
      source: "targets-file",
      explicit: true,
      botsRoot,
      configPath,
      rawTargets: cfg.bots,
    };
  }

  const envBots = env[ORCA_BOTS_ENV_VAR];
  if (envBots !== undefined && envBots.trim() !== "") {
    return {
      source: "env",
      explicit: true,
      botsRoot: initialBotsRoot,
      rawTargets: parseCommaSeparatedBots(envBots, ORCA_BOTS_ENV_VAR),
    };
  }

  for (const candidate of defaultConfigPaths(home, initialBotsRoot)) {
    try {
      await fs.stat(candidate);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    const cfg = await readTargetsConfigFile(candidate);
    const botsRoot =
      cliBotsRoot ??
      (cfg.botsRoot !== undefined ? resolve(expandHomePath(cfg.botsRoot, home)) : initialBotsRoot);
    return {
      source: "config-file",
      explicit: true,
      botsRoot,
      configPath: candidate,
      rawTargets: cfg.bots,
    };
  }

  return {
    source: "default",
    explicit: false,
    botsRoot: initialBotsRoot,
    rawTargets: [...DEFAULT_ORCA_BOTS],
  };
}

async function writeAtomicFile(targetPath: string, content: string, mode?: number): Promise<void> {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined && process.platform !== "win32") {
      await fs.chmod(tmpPath, mode);
    }
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function copyAtomicExecutable(sourcePath: string, targetPath: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.copyFile(sourcePath, tmpPath);
    if (process.platform !== "win32") {
      await fs.chmod(tmpPath, 0o755);
    }
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

class MissingExplicitTargetsError extends Error {
  readonly missing: Array<{ target: string; botDir: string; reason: string }>;

  constructor(missing: Array<{ target: string; botDir: string; reason: string }>) {
    const details = missing.map((item) => `"${item.target}" (${item.botDir}: ${item.reason})`).join("; ");
    super(`Explicit bot target directory not found: ${details}`);
    this.name = "MissingExplicitTargetsError";
    this.missing = missing;
  }
}

/**
 * Core installer routine (exported for direct unit testing as well as CLI execution).
 * Never writes or symlinks anything into `~/.agents/skills` or `~/.claude/skills`.
 */
export async function executeOrcaInstall(options: OrcaInstallOptions): Promise<OrcaInstallResult> {
  const env = options.env ?? process.env;
  const home = resolveEffectiveHome({ env, homeDir: options.homeDir });
  const dryRun = Boolean(options.dryRun);

  let binDir: string;
  if (options.binDir !== undefined) {
    const trimmedBinDir = options.binDir.trim();
    if (!trimmedBinDir) {
      throw new Error("--bin-dir must not be empty.");
    }
    binDir = resolve(expandHomePath(trimmedBinDir, home));
  } else {
    binDir = join(home, ".local", "bin");
  }
  const binPath = join(binDir, APP_NAME);

  const config = await resolveTargetsConfig({
    bots: options.bots,
    botsRoot: options.botsRoot,
    targetsFile: options.targetsFile,
    env,
    homeDir: home,
  });

  // Resolve and deduplicate targets before touching the filesystem.
  const seenSkillPaths = new Set<string>();
  const resolvedTargets: ResolvedBotTarget[] = [];
  for (const rawTarget of config.rawTargets) {
    const resolvedTarget = resolveBotTarget(rawTarget, config.botsRoot, home);
    if (seenSkillPaths.has(resolvedTarget.skillPath)) continue;
    seenSkillPaths.add(resolvedTarget.skillPath);
    resolvedTargets.push(resolvedTarget);
  }

  const readyToInstall: ResolvedBotTarget[] = [];
  const skipped: SkippedBotTarget[] = [];
  const missingExplicit: Array<{ target: string; botDir: string; reason: string }> = [];

  for (const entry of resolvedTargets) {
    let stat: Awaited<ReturnType<typeof fs.stat>> | undefined;
    try {
      stat = await fs.stat(entry.botDir);
    } catch (error) {
      if (isEnoent(error)) {
        const reason = "bot directory does not exist";
        if (config.explicit) {
          missingExplicit.push({ target: entry.target, botDir: entry.botDir, reason });
        } else {
          skipped.push({
            target: entry.target,
            botDir: entry.botDir,
            skillPath: entry.skillPath,
            reason,
          });
        }
        continue;
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      const reason = "path is not a directory";
      if (config.explicit) {
        missingExplicit.push({ target: entry.target, botDir: entry.botDir, reason });
      } else {
        skipped.push({
          target: entry.target,
          botDir: entry.botDir,
          skillPath: entry.skillPath,
          reason,
        });
      }
      continue;
    }

    // Defense-in-depth: also check realpaths in case botDir or botDir/skills symlinks into a global skill dir.
    const realBotDir = await fs.realpath(entry.botDir);
    const realSkillDir = basename(realBotDir) === "skills" ? realBotDir : join(realBotDir, "skills");
    assertNotGlobalSkillDir(realSkillDir, home);
    try {
      const existingRealSkillDir = await fs.realpath(entry.skillDir);
      assertNotGlobalSkillDir(existingRealSkillDir, home);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    readyToInstall.push(entry);
  }

  if (missingExplicit.length > 0) {
    throw new MissingExplicitTargetsError(missingExplicit);
  }

  const self = resolveSelfInvocation();

  if (!dryRun) {
    await fs.mkdir(binDir, { recursive: true });
    if (self.mode === "compiled") {
      await copyAtomicExecutable(self.binaryPath, binPath);
    } else {
      const wrapper = `#!/bin/sh\nexec ${self.shellCommand} "$@"\n`;
      await writeAtomicFile(binPath, wrapper, 0o755);
    }

    for (const entry of readyToInstall) {
      await fs.mkdir(join(entry.skillDir, ORCA_SKILL_NAME), { recursive: true });
      await writeAtomicFile(entry.skillPath, ORCA_SKILL_MARKDOWN, 0o644);
    }
  }

  const installed: InstalledBotTarget[] = readyToInstall.map((entry) => ({
    target: entry.target,
    botDir: entry.botDir,
    skillPath: entry.skillPath,
  }));

  return {
    ok: true,
    dryRun,
    mode: self.mode,
    binPath,
    botsRoot: config.botsRoot,
    source: config.source,
    ...(config.configPath !== undefined ? { configPath: config.configPath } : {}),
    installed,
    skipped,
    skillPaths: installed.map((item) => item.skillPath),
  };
}

/**
 * CLI handler for:
 * `tradingagents orca-install [--bin-dir <dir>] [--bots <list>] [--bots-root <dir>] [--targets-file <path>] [--dry-run] [--json]`
 */
export async function runOrcaInstallCommand(options: OrcaInstallOptions): Promise<number> {
  try {
    const payload = await executeOrcaInstall(options);
    if (options.json) {
      toOut(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const prefix = payload.dryRun ? "[dry-run] Would install" : "Installed";
      const lines = [
        `${prefix} ${APP_NAME} (${payload.mode}) to ${payload.binPath}`,
        ...payload.installed.map((item) => `${prefix} Orca skill (${item.target}) to ${item.skillPath}`),
      ];
      toOut(`${lines.join("\n")}\n`);
      for (const item of payload.skipped) {
        const warnPrefix = payload.dryRun ? "[dry-run] Warning: would skip" : "Warning: skipped";
        toErr(`${warnPrefix} default bot "${item.target}" (${item.reason}: ${item.botDir})\n`);
      }
      if (payload.installed.length === 0) {
        toErr(
          `Warning: no Orca bot directories found under ${payload.botsRoot}; pass --bots, --bots-root, ${ORCA_BOTS_ENV_VAR}, or a targets JSON config to install skills.\n`,
        );
      }
    }
    return 0;
  } catch (error) {
    const reason = errorText(error);
    if (options.json) {
      const extra = error instanceof MissingExplicitTargetsError ? { missing: error.missing } : undefined;
      toOut(
        `${JSON.stringify(
          {
            ok: false,
            dryRun: Boolean(options.dryRun),
            error: reason,
            ...extra,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      toErr(`orca-install failed: ${reason}\n`);
    }
    return 1;
  }
}
