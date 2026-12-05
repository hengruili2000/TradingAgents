// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Local installer for Orca integration (`tradingagents orca-install`).
 * Atomically installs the runnable `tradingagents` binary/wrapper into `<binDir>/tradingagents`
 * and writes the shared skill into `<skillDir>/tradingagents-research/SKILL.md`.
 */
import { promises as fs, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { toErr, toOut } from "../cli/output.js";
import { APP_NAME, errorText } from "../contracts/index.js";
import { ORCA_SKILL_MARKDOWN, ORCA_SKILL_NAME } from "./skill-template.js";

export type SelfInvocation =
  | { mode: "compiled"; binaryPath: string; shellCommand: string }
  | { mode: "script"; runtimePath: string; scriptPath: string; shellCommand: string };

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

export type OrcaInstallOptions = {
  binDir?: string | undefined;
  skillDir?: string | undefined;
  json: boolean;
};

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

/** CLI handler for `tradingagents orca-install [--bin-dir <dir>] [--skill-dir <dir>] [--json]`. */
export async function runOrcaInstallCommand(options: OrcaInstallOptions): Promise<number> {
  const binDir = resolve(options.binDir ?? join(homedir(), ".local", "bin"));
  const skillDir = resolve(options.skillDir ?? join(homedir(), ".agents", "skills"));
  const binPath = join(binDir, APP_NAME);
  const skillTargetDir = join(skillDir, ORCA_SKILL_NAME);
  const skillPath = join(skillTargetDir, "SKILL.md");

  try {
    const self = resolveSelfInvocation();
    await fs.mkdir(binDir, { recursive: true });
    if (self.mode === "compiled") {
      await copyAtomicExecutable(self.binaryPath, binPath);
    } else {
      const wrapper = `#!/bin/sh\nexec ${self.shellCommand} "$@"\n`;
      await writeAtomicFile(binPath, wrapper, 0o755);
    }

    await fs.mkdir(skillTargetDir, { recursive: true });
    await writeAtomicFile(skillPath, ORCA_SKILL_MARKDOWN, 0o644);

    const payload = {
      ok: true,
      mode: self.mode,
      binPath,
      skillPath,
    };
    if (options.json) {
      toOut(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      toOut(
        `${[
          `Installed ${APP_NAME} (${self.mode}) to ${binPath}`,
          `Installed Orca skill to ${skillPath}`,
        ].join("\n")}\n`,
      );
    }
    return 0;
  } catch (error) {
    const reason = errorText(error);
    if (options.json) {
      toOut(`${JSON.stringify({ ok: false, error: reason }, null, 2)}\n`);
    } else {
      toErr(`orca-install failed: ${reason}\n`);
    }
    return 1;
  }
}
