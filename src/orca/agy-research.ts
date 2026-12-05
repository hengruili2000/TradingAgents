// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Zero-API-key Antigravity (`agy`) multi-agent research orchestrator (`tradingagents research`).
 *
 * Pipeline:
 *   Stage A: Fail-closed context sanitization + deterministic portfolio pre-computation
 *   Stage B: Parallel specialist execution via `agy -p` on `fastModel`
 *   Stage C: Deterministic evidence consolidation & collision-free citation remapping
 *   Stage D: Lead synthesis via `agy -p` on `leadModel` + sequential citation numbering & Sources footer
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentFile } from "../agents/agent-file.js";
import { builtinCatalog, type Catalog, loadCatalog, matchTools, withSkills } from "../agents/catalog.js";
import { toErr, toOut } from "../cli/output.js";
import type { Paths } from "../config/index.js";
import { errorText, type JsonValue, numberCitations, sourceLine } from "../contracts/index.js";
import { dataToolNames } from "../engine/index.js";
import { citationsOf, type EvidenceRecord } from "../tools/evidence-store.js";
import { resolveSelfInvocation, shellQuote } from "./install.js";
import { formatSanitizeSummary, type NormalizedPortfolio, sanitizeFile } from "./sanitize.js";
import { buildOrcaToolbox, type OrcaToolbox } from "./tool-cli.js";
import { WorkspaceEvidenceStore } from "./workspace-store.js";

export const DEFAULT_LEAD_MODEL = "gemini-pro-orchestrator";
export const DEFAULT_FAST_MODEL = "gemini-4-hydrogen-medium";
export const DEFAULT_AGENTS = ["equity", "macro", "quant", "risk"] as const;
export const DEFAULT_TIMEOUT_SEC = 240;
export const DEFAULT_LANG = "zh";

export type ResearchLanguage = "zh" | "en";

export type ResearchCommandOptions = {
  question: string;
  skill?: string | undefined;
  agents?: string | undefined;
  contextFile?: string | undefined;
  outMd?: string | undefined;
  metaJson?: string | undefined;
  leadModel?: string | undefined;
  fastModel?: string | undefined;
  agyBin?: string | undefined;
  timeout?: string | undefined;
  lang?: string | undefined;
  workspace?: string | undefined;
  json: boolean;
  paths: Paths;
};

export type AgentRunMeta = {
  name: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  evidenceCount: number;
  error?: string;
};

export type ResearchMeta = {
  ok: boolean;
  question: string;
  skill: string;
  leadModel: string;
  fastModel: string;
  agents: AgentRunMeta[];
  durationMs: number;
  sourcesCount: number;
  outMd: string | null;
  precomputedPortfolio: boolean;
  error?: string;
};

type AgySpawnResult = {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
};

type SpecialistOutcome = AgentRunMeta & {
  dir: string;
  report: string;
};

const POSIX = process.platform !== "win32";

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (POSIX) {
    const stat = await fs.lstat(dir);
    if (stat.mode & 0o077) await fs.chmod(dir, 0o700);
  }
}

export function resolveDefaultAgyBin(): string {
  const fromEnv = process.env.TRADINGAGENTS_AGY_BIN?.trim();
  if (fromEnv) return fromEnv;
  const preferred = "/Users/henryli/.local/bin/agy";
  return existsSync(preferred) ? preferred : "agy";
}

function firstSentence(text: string): string {
  const idx = text.indexOf(". ");
  const line = idx > 0 ? text.slice(0, idx + 1) : text;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function spawnAgy(params: {
  agyBin: string;
  prompt: string;
  model: string;
  workDir: string;
  timeoutSec: number;
}): Promise<AgySpawnResult> {
  const { agyBin, prompt, model, workDir, timeoutSec } = params;
  const startedAt = Date.now();
  const args = [
    "-p",
    prompt,
    "--model",
    model,
    "--mode",
    "auto",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--add-dir",
    workDir,
    "--print-timeout",
    `${timeoutSec}s`,
  ];

  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const child = spawn(agyBin, args, {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });

    const hardTimeoutMs = (timeoutSec + 30) * 1000;
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 5_000).unref();
    }, hardTimeoutMs);
    timer.unref();

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        exitCode: -1,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
        error: errorText(error),
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = code ?? (timedOut ? 124 : 1);
      const ok = !timedOut && exitCode === 0 && stdout.trim().length > 0;
      const error = timedOut
        ? `Timed out after ${timeoutSec}s`
        : exitCode !== 0
          ? stderr.trim() || `Exited with code ${exitCode}`
          : stdout.trim().length === 0
            ? "Empty response from agy"
            : undefined;
      resolvePromise({
        ok,
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
        ...(error ? { error } : {}),
      });
    });
  });
}

async function runDeterministicPortfolioPrecomputation(
  portfolio: NormalizedPortfolio,
  toolbox: OrcaToolbox,
  precomputedDir: string,
): Promise<{ text: string; computed: boolean }> {
  await ensurePrivateDir(precomputedDir);
  const workspace = await WorkspaceEvidenceStore.open(precomputedDir);
  const controller = new AbortController();
  const sections: string[] = [];
  let computed = false;

  try {
    const benchmark = portfolio.benchmark ?? "SPY";
    const uniqueSymbols = [...new Set([...portfolio.holdings.map((h) => h.symbol), benchmark])];

    const execTool = async (name: string, args: JsonValue) => {
      const scope = workspace.nextScope(controller.signal);
      return toolbox.registry.execute({ callId: randomUUID(), name, args }, toolbox.allowedAll, {
        signal: controller.signal,
        clock: toolbox.clock,
        evidence: scope,
      });
    };

    const priceIds = new Map<string, string>();
    const priceResults = await Promise.all(
      uniqueSymbols.map(async (symbol) => {
        const outcome = await execTool("price_history", {
          symbol,
          period: "1y",
          interval: "daily",
        });
        return { symbol, outcome };
      }),
    );

    const priceLines: string[] = [];
    for (const { symbol, outcome } of priceResults) {
      if (outcome.failure === undefined && outcome.evidence) {
        priceIds.set(symbol, outcome.evidence);
        priceLines.push(`- ${symbol} (1y daily price_history): ${outcome.summary} [pre:${outcome.evidence}]`);
      } else {
        priceLines.push(`- ${symbol} (1y daily price_history): unavailable (${outcome.summary})`);
      }
    }
    sections.push(`### 1-Year Price History Fetched\n${priceLines.join("\n")}`);

    const validHoldings = portfolio.holdings.filter((h) => priceIds.has(h.symbol));
    if (validHoldings.length >= 2) {
      const benchmarkId = priceIds.get(benchmark);
      const riskOutcome = await execTool("portfolio_risk", {
        holdings: validHoldings.map((h) => ({
          series: { ref: priceIds.get(h.symbol) as string },
          weight: h.weight,
        })),
        ...(benchmarkId ? { benchmark: { ref: benchmarkId } } : {}),
      });
      if (riskOutcome.failure === undefined && riskOutcome.evidence) {
        computed = true;
        sections.push(
          `### Deterministic Portfolio Risk [pre:${riskOutcome.evidence}]\n${riskOutcome.output}\n(Cite as [pre:${riskOutcome.evidence}])`,
        );
      } else {
        sections.push(`### Deterministic Portfolio Risk\nUnavailable: ${riskOutcome.output}`);
      }

      const optSeries = validHoldings.map((h) => ({ ref: priceIds.get(h.symbol) as string }));
      const [minVarOutcome, riskParityOutcome] = await Promise.all([
        execTool("optimize_portfolio", {
          series: optSeries,
          method: "min_variance",
          frontier_points: 3,
        }),
        execTool("optimize_portfolio", {
          series: optSeries,
          method: "risk_parity",
          frontier_points: 0,
        }),
      ]);

      if (minVarOutcome.failure === undefined && minVarOutcome.evidence) {
        computed = true;
        sections.push(
          `### Deterministic Minimum-Variance Optimization [pre:${minVarOutcome.evidence}]\n${minVarOutcome.output}\n(Cite as [pre:${minVarOutcome.evidence}])`,
        );
      }
      if (riskParityOutcome.failure === undefined && riskParityOutcome.evidence) {
        computed = true;
        sections.push(
          `### Deterministic Risk-Parity Optimization [pre:${riskParityOutcome.evidence}]\n${riskParityOutcome.output}\n(Cite as [pre:${riskParityOutcome.evidence}])`,
        );
      }
    }

    sections.push(
      "### Scope Note\n" +
        "These deterministic pre-computed figures cover linear daily-return covariance, annualized volatility, " +
        "drawdown, 1-day VaR/expected shortfall, beta, and long-only optimization weights for the underlying equities/ETFs. " +
        "Options non-linear Greeks (Delta/Gamma/Vega/Theta), multi-leg spread payoff caps, broker margin cushions, " +
        "and intraday 0DTE P&L are outside TradingAgents' scope and remain handled natively by `bot:投资顾问`.",
    );

    await workspace.flush();
    return { text: sections.join("\n\n"), computed };
  } finally {
    await workspace.close();
  }
}

function buildSpecialistBrief(params: {
  spec: AgentFile;
  catalog: Catalog;
  toolbox: OrcaToolbox;
  availableDataTools: string[];
  computeAndEvidenceTools: string[];
  selfCmd: string;
  specialistDir: string;
  question: string;
  contextSummary?: string | undefined;
  precomputedText?: string | undefined;
}): string {
  const {
    spec,
    catalog,
    toolbox,
    availableDataTools,
    computeAndEvidenceTools,
    selfCmd,
    specialistDir,
    question,
    contextSummary,
    precomputedText,
  } = params;

  const matched = matchTools(spec.tools, availableDataTools);
  const allowedTools = [...new Set([...matched.tools, ...computeAndEvidenceTools])];
  const toolLines = allowedTools.map((name) => {
    const entry = toolbox.byName.get(name);
    const desc = entry ? firstSentence(entry.description) : "";
    return `- \`${name}\`: ${desc}`;
  });

  const quotedWs = shellQuote(specialistDir);
  const sections: string[] = [
    `# Specialist Assignment: ${spec.label} (${spec.name})`,
    "",
    withSkills(spec, catalog.skills),
    "",
    "## Research Question",
    question,
  ];

  if (contextSummary) {
    sections.push("", "## Sanitized Context", contextSummary);
  }
  if (precomputedText) {
    sections.push(
      "",
      "## Pre-Computed Portfolio Evidence (Already Computed; Cite as [pre:eN] If Referenced)",
      precomputedText,
    );
  }

  sections.push(
    "",
    "## How to Run Tools",
    "Use your shell tool to call the local TradingAgents CLI directly (no API keys needed):",
    `- Inspect a tool's input schema: \`${selfCmd} tool schema <tool-name>\``,
    `- Call a tool and record evidence: \`${selfCmd} tool call <tool-name> --workspace ${quotedWs} --args '<json>'\``,
    "",
    "### Allowed Available Tools",
    ...toolLines,
    "",
    "## Output & Citation Rules (Strict)",
    `1. Always pass \`--workspace ${quotedWs}\` on every \`tool call\` so evidence IDs (\`e1\`, \`e2\`, ...) are persisted in your workspace.`,
    `2. Each \`tool call\` prints \`Evidence: eN\`. Cite EVERY fetched or computed number inline as \`[${spec.name}:eN]\` (for example \`[${spec.name}:e1]\`).`,
    "3. Use compute tools (`calc`, `returns_risk`, `beta`, `correlation`, `indicators`, `dcf`, `portfolio_risk`, `optimize_portfolio`) for derived metrics instead of mental math.",
    "4. Never fabricate or extrapolate figures. Explicitly state any data gap if a tool returns no data.",
    "5. Keep your final response focused, structured, and dense with cited facts so the Lead Synthesizer can integrate it cleanly.",
  );

  return sections.join("\n");
}

/**
 * Rewrite both `[<prefix>:eK]` (or any `<otherPrefix>:eK`) and bare `[eK]` in a single pass
 * to globally unique unified `[eM]` IDs, avoiding double-rewriting and cross-specialist collisions.
 */
export function rewriteCitationsToGlobal(
  text: string,
  currentPrefix: string,
  localToGlobal: ReadonlyMap<string, string>,
  allPrefixedToGlobal: ReadonlyMap<string, string>,
): string {
  const token = String.raw`(?:([a-z][a-z0-9_-]*):)?(e[1-9]\d*)`;
  const item = String.raw`${token}(?:\s*[-\u2013\u2014]\s*${token})?`;
  const groupRegex = new RegExp(String.raw`\[\s*(${item}(?:\s*[,;]\s*${item})*)\s*\]`, "g");

  const resolveOne = (prefix: string | undefined, localId: string): string | undefined => {
    if (prefix === undefined || prefix === currentPrefix) {
      return localToGlobal.get(localId);
    }
    return allPrefixedToGlobal.get(`${prefix}:${localId}`);
  };

  return text.replace(groupRegex, (whole, group: string) => {
    const mapped: string[] = [];
    let anyResolved = false;

    for (const rawItem of group.split(/[,;]/)) {
      const parts = rawItem.split(/[-\u2013\u2014]/).map((s) => s.trim());
      const startMatch = /^(?:([a-z][a-z0-9_-]*):)?(e[1-9]\d*)$/.exec(parts[0] ?? "");
      if (!startMatch) continue;
      const startPrefix = startMatch[1];
      const startLocal = startMatch[2] as string;

      if (parts.length === 1) {
        const g = resolveOne(startPrefix, startLocal);
        if (g) {
          anyResolved = true;
          mapped.push(g);
        }
        continue;
      }

      const endMatch = /^(?:([a-z][a-z0-9_-]*):)?(e[1-9]\d*)$/.exec(parts[1] ?? "");
      if (!endMatch) {
        const g = resolveOne(startPrefix, startLocal);
        if (g) {
          anyResolved = true;
          mapped.push(g);
        }
        continue;
      }
      const endPrefix = endMatch[1] ?? startPrefix;
      const endLocal = endMatch[2] as string;
      const a = Number(startLocal.slice(1));
      const b = Number(endLocal.slice(1));
      if (startPrefix === endPrefix && Number.isInteger(a) && Number.isInteger(b)) {
        const step = a <= b ? 1 : -1;
        for (let n = a; ; n += step) {
          const g = resolveOne(startPrefix, `e${n}`);
          if (g) {
            anyResolved = true;
            mapped.push(g);
          }
          if (n === b) break;
        }
      } else {
        const g1 = resolveOne(startPrefix, startLocal);
        const g2 = resolveOne(endPrefix, endLocal);
        if (g1) {
          anyResolved = true;
          mapped.push(g1);
        }
        if (g2) {
          anyResolved = true;
          mapped.push(g2);
        }
      }
    }

    if (!anyResolved) return whole;
    const deduped = [...new Set(mapped)];
    return `[${deduped.join(", ")}]`;
  });
}

function formatEvidenceDirectoryLine(record: EvidenceRecord): string {
  const about = [
    record.provenance.source,
    ...(record.provenance.as_of ? [`as of ${record.provenance.as_of}`] : []),
  ].join(", ");
  return `[${record.id}] ${record.tool}${record.label ? ` ${record.label}` : ""} (${about})`;
}

function buildLeadBrief(params: {
  question: string;
  skillName: string;
  skillBody: string;
  lang: ResearchLanguage;
  contextSummary?: string | undefined;
  precomputedText?: string | undefined;
  specialistReports: Array<{
    name: string;
    label: string;
    ok: boolean;
    report: string;
    error?: string | undefined;
  }>;
  unifiedRecords: readonly EvidenceRecord[];
}): string {
  const {
    question,
    skillName,
    skillBody,
    lang,
    contextSummary,
    precomputedText,
    specialistReports,
    unifiedRecords,
  } = params;

  const langInstructions =
    lang === "zh"
      ? [
          "Write the final institutional-grade research report in Simplified Chinese (简体中文).",
          "Lead immediately with the core thesis / conclusion (核心结论与观点), followed by:",
          "- 核心财务与估值指标 (Key Financial & Valuation Metrics, in clean Markdown tables where helpful)",
          "- 情景分析 (Bull / Base / Bear Scenarios)",
          "- 风险矩阵与早期预警信号 (Risk Matrix & Early Warning Triggers)",
          "- 数据缺口与范围说明 (Data Gaps & Scope Boundaries, if applicable)",
        ]
      : [
          "Write the final institutional-grade research report in English.",
          "Lead immediately with the Executive Thesis / Conclusion, followed by:",
          "- Key Financial & Valuation Metrics (in clean Markdown tables where helpful)",
          "- Bull / Base / Bear Scenarios",
          "- Risk Matrix & Early Warning Triggers",
          "- Data Gaps & Scope Boundaries (if applicable)",
        ];

  const sections: string[] = [
    "# Lead Investment Research Synthesizer",
    "",
    "You are the Lead Research Synthesizer. Weigh the specialist reports and deterministic evidence below into a single cohesive, institutional-grade report. Do NOT run external tools unless strictly necessary; synthesize directly from the verified evidence below.",
    "",
    `## Selected Research Skill: ${skillName}`,
    skillBody,
    "",
    "## Language & Structure Requirements",
    ...langInstructions,
    "",
    "## Citation Rules (CRITICAL)",
    "1. Preserve the exact unified evidence IDs (`[e1]`, `[e2]`, `[e3]`, or `[e1, e2]`) on EVERY factual figure, metric, date, and filing reference.",
    "2. ONLY cite IDs that appear in the Unified Evidence Directory below. NEVER invent new `[eN]` IDs.",
    "3. Do NOT write a manual numbered `Sources:` or `References:` section at the end — the orchestrator will automatically renumber `[eM]` citations to `[1]`, `[2]` and append the canonical `Sources:` footer.",
    "4. Distinguish clearly between observed facts (with `[eM]` citations) and analytical inferences.",
    "",
    "## User Question",
    question,
  ];

  if (contextSummary) {
    sections.push("", "## Sanitized Context", contextSummary);
  }

  if (precomputedText) {
    sections.push("", "## Pre-Computed Portfolio Evidence (Unified IDs)", precomputedText);
  }

  if (specialistReports.length > 0) {
    sections.push("", "## Specialist Reports (Unified Citation IDs)");
    for (const s of specialistReports) {
      if (s.ok) {
        sections.push(`\n### ${s.label} (${s.name})\n${s.report.trim()}`);
      } else {
        sections.push(
          `\n### ${s.label} (${s.name}) [UNAVAILABLE]\nThis specialist did not complete (${s.error ?? "unknown error"}). Note this gap where relevant.`,
        );
      }
    }
  }

  sections.push(
    "",
    "## Unified Evidence Directory",
    unifiedRecords.length > 0
      ? unifiedRecords.map(formatEvidenceDirectoryLine).join("\n")
      : "(No tool evidence records were produced.)",
  );

  return sections.join("\n");
}

async function writeFileEnsuringDir(filePath: string, content: string): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

/** CLI handler for `tradingagents research "<question>" [flags]`. */
export async function runResearchCommand(options: ResearchCommandOptions): Promise<number> {
  const startedAt = Date.now();
  const question = options.question.trim();
  if (!question) {
    toErr("The research question is empty.\n");
    return 2;
  }

  // Validate timeout and language early.
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (options.timeout !== undefined) {
    const parsed = Number(options.timeout);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toErr(`Invalid --timeout value: ${options.timeout} (must be a positive number of seconds).\n`);
      return 2;
    }
    timeoutSec = Math.floor(parsed);
  }

  const rawLang = (options.lang ?? DEFAULT_LANG).trim().toLowerCase();
  if (rawLang !== "zh" && rawLang !== "en") {
    toErr(`Invalid --lang value: ${options.lang} (must be "zh" or "en").\n`);
    return 2;
  }
  const lang: ResearchLanguage = rawLang;

  // Stage A.1: Fail-closed sanitization BEFORE loading anything heavy or spawning any agy process.
  let sanitizedPortfolio: NormalizedPortfolio | undefined;
  let contextSummary: string | undefined;
  if (options.contextFile !== undefined) {
    const sanitized = await sanitizeFile(options.contextFile);
    if (!sanitized.ok) {
      if (options.json) {
        toOut(`${JSON.stringify(sanitized, null, 2)}\n`);
      } else {
        toErr(`${sanitized.reason}\n`);
      }
      return 2;
    }
    if (sanitized.kind === "portfolio") {
      sanitizedPortfolio = sanitized.portfolio;
      contextSummary = formatSanitizeSummary(sanitized);
    } else {
      contextSummary = await fs.readFile(options.contextFile, "utf8");
    }
  }

  // Load catalog of agents & skills.
  const catalog: Catalog = await loadCatalog(
    {
      agents: options.paths.agents,
      skills: options.paths.skills,
      shared: options.paths.sharedSkills,
    },
    dataToolNames(),
  ).catch(() => builtinCatalog());

  // Resolve skill.
  const skillName = options.skill?.trim() || (sanitizedPortfolio ? "portfolio-review" : "full-analysis");
  const selectedSkill = catalog.skills.find((s) => s.name === skillName);
  if (!selectedSkill) {
    const available = catalog.skills.map((s) => s.name).join(", ");
    toErr(`Unknown --skill "${skillName}". Available skills: ${available}\n`);
    return 2;
  }

  // Resolve specialist agents.
  let selectedAgentSpecs: AgentFile[] = [];
  const rawAgents = options.agents?.trim();
  if (rawAgents === undefined) {
    selectedAgentSpecs = DEFAULT_AGENTS.map((name) => catalog.agents.find((a) => a.name === name)).filter(
      (a): a is NonNullable<typeof a> => a !== undefined,
    );
  } else if (rawAgents.toLowerCase() === "none") {
    selectedAgentSpecs = [];
  } else {
    const requested = [
      ...new Set(
        rawAgents
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    if (requested.length === 0) {
      toErr(`Invalid --agents value: "${options.agents}". Specify comma-separated agent names or "none".\n`);
      return 2;
    }
    for (const name of requested) {
      const found = catalog.agents.find((a) => a.name === name);
      if (!found) {
        const available = catalog.agents.map((a) => a.name).join(", ");
        toErr(`Unknown specialist agent "${name}". Available agents: ${available}\n`);
        return 2;
      }
      selectedAgentSpecs.push(found);
    }
  }

  const leadModel = options.leadModel?.trim() || DEFAULT_LEAD_MODEL;
  const fastModel = options.fastModel?.trim() || DEFAULT_FAST_MODEL;
  const agyBin = options.agyBin?.trim() || resolveDefaultAgyBin();

  const preserveWorkspace = options.workspace !== undefined;
  const runDir = preserveWorkspace
    ? resolve(options.workspace as string)
    : await fs.mkdtemp(join(tmpdir(), "ta-research-"));
  await ensurePrivateDir(runDir);

  const writeFailureMeta = async (error: string, agentMetas: AgentRunMeta[], precomputed: boolean) => {
    const meta: ResearchMeta = {
      ok: false,
      question,
      skill: selectedSkill.name,
      leadModel,
      fastModel,
      agents: agentMetas,
      durationMs: Date.now() - startedAt,
      sourcesCount: 0,
      outMd: options.outMd ? resolve(options.outMd) : null,
      precomputedPortfolio: precomputed,
      error,
    };
    if (options.metaJson) {
      await writeFileEnsuringDir(options.metaJson, `${JSON.stringify(meta, null, 2)}\n`);
    }
    if (options.json) {
      toOut(`${JSON.stringify(meta, null, 2)}\n`);
    } else {
      toErr(`Research failed: ${error}\n`);
    }
  };

  try {
    const toolbox = await buildOrcaToolbox(options.paths);
    const availableDataTools = toolbox.entries
      .filter((e) => e.kind === "data" && e.available)
      .map((e) => e.name);
    const computeAndEvidenceTools = toolbox.entries
      .filter((e) => (e.kind === "compute" || e.name === "evidence") && e.available)
      .map((e) => e.name);

    // Stage A.2: Deterministic portfolio pre-computation.
    const precomputedDir = join(runDir, "precomputed");
    let precomputedText: string | undefined;
    let precomputedPortfolio = false;
    if (sanitizedPortfolio && sanitizedPortfolio.holdings.length >= 2) {
      const pre = await runDeterministicPortfolioPrecomputation(sanitizedPortfolio, toolbox, precomputedDir);
      precomputedText = pre.text;
      precomputedPortfolio = pre.computed;
    }

    // Stage B: Parallel specialist execution on fastModel.
    const selfCmd = resolveSelfInvocation().shellCommand;
    const specialistOutcomes: SpecialistOutcome[] = await Promise.all(
      selectedAgentSpecs.map(async (spec): Promise<SpecialistOutcome> => {
        const specialistDir = join(runDir, "specialists", spec.name);
        await ensurePrivateDir(specialistDir);
        const brief = buildSpecialistBrief({
          spec,
          catalog,
          toolbox,
          availableDataTools,
          computeAndEvidenceTools,
          selfCmd,
          specialistDir,
          question,
          contextSummary,
          precomputedText,
        });
        const res = await spawnAgy({
          agyBin,
          prompt: brief,
          model: fastModel,
          workDir: specialistDir,
          timeoutSec,
        });
        const records = await WorkspaceEvidenceStore.readRecords(specialistDir).catch(() => []);
        return {
          name: spec.name,
          dir: specialistDir,
          ok: res.ok,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          evidenceCount: records.length,
          report: res.stdout.trim(),
          ...(res.error ? { error: res.error } : {}),
        };
      }),
    );

    const anySpecialistSucceeded = specialistOutcomes.some((s) => s.ok);
    const precomputedRecords = precomputedText
      ? await WorkspaceEvidenceStore.readRecords(precomputedDir).catch(() => [])
      : [];

    if (selectedAgentSpecs.length > 0 && !anySpecialistSucceeded && precomputedRecords.length === 0) {
      const details = specialistOutcomes
        .map((s) => `${s.name}: ${s.error ?? `exit ${s.exitCode}`}`)
        .join("; ");
      await writeFailureMeta(
        `All specialist runs failed (${details})`,
        specialistOutcomes.map(({ dir: _, report: __, ...meta }) => meta),
        precomputedPortfolio,
      );
      return 1;
    }

    // Stage C: Deterministic evidence & citation consolidation.
    let nextId = 1;
    const unifiedById = new Map<string, EvidenceRecord>();
    const unifiedRecords: EvidenceRecord[] = [];
    const bucketMaps = new Map<string, Map<string, string>>();
    const allPrefixedToGlobal = new Map<string, string>();

    const registerBucket = (prefix: string, records: readonly EvidenceRecord[]) => {
      const localMap = new Map<string, string>();
      for (const rec of records) {
        const globalId = `e${nextId++}`;
        const unified: EvidenceRecord = { ...rec, id: globalId };
        unifiedById.set(globalId, unified);
        unifiedRecords.push(unified);
        localMap.set(rec.id, globalId);
        allPrefixedToGlobal.set(`${prefix}:${rec.id}`, globalId);
      }
      bucketMaps.set(prefix, localMap);
    };

    if (precomputedRecords.length > 0) {
      registerBucket("pre", precomputedRecords);
    }
    for (const outcome of specialistOutcomes) {
      const records = await WorkspaceEvidenceStore.readRecords(outcome.dir).catch(() => []);
      registerBucket(outcome.name, records);
    }

    const rewrittenPrecomputed =
      precomputedText !== undefined
        ? rewriteCitationsToGlobal(
            precomputedText,
            "pre",
            bucketMaps.get("pre") ?? new Map(),
            allPrefixedToGlobal,
          )
        : undefined;

    const rewrittenSpecialists = specialistOutcomes.map((outcome) => {
      const spec = selectedAgentSpecs.find((a) => a.name === outcome.name);
      return {
        name: outcome.name,
        label: spec?.label ?? outcome.name,
        ok: outcome.ok,
        report: outcome.ok
          ? rewriteCitationsToGlobal(
              outcome.report,
              outcome.name,
              bucketMaps.get(outcome.name) ?? new Map(),
              allPrefixedToGlobal,
            )
          : "",
        error: outcome.error,
      };
    });

    // Stage D: Lead synthesis on leadModel.
    const leadDir = join(runDir, "lead");
    await ensurePrivateDir(leadDir);
    const leadBrief = buildLeadBrief({
      question,
      skillName: selectedSkill.name,
      skillBody: selectedSkill.body,
      lang,
      contextSummary,
      precomputedText: rewrittenPrecomputed,
      specialistReports: rewrittenSpecialists,
      unifiedRecords,
    });

    const leadResult = await spawnAgy({
      agyBin,
      prompt: leadBrief,
      model: leadModel,
      workDir: leadDir,
      timeoutSec,
    });

    const agentMetas: AgentRunMeta[] = specialistOutcomes.map(({ dir: _, report: __, ...meta }) => meta);
    if (!leadResult.ok) {
      await writeFailureMeta(
        `Lead synthesis failed: ${leadResult.error ?? `exit ${leadResult.exitCode}`}`,
        agentMetas,
        precomputedPortfolio,
      );
      return 1;
    }

    // Number citations sequentially and append canonical Sources: footer.
    const rawReport = leadResult.stdout.trim();
    const { sources } = citationsOf(rawReport, (id) => unifiedById.get(id));
    const numberedBody = numberCitations(rawReport, sources).trimEnd();
    const finalReport =
      sources.length > 0
        ? `${numberedBody}\n\nSources:\n${sources.map(sourceLine).join("\n")}\n`
        : `${numberedBody}\n`;

    if (options.outMd) {
      await writeFileEnsuringDir(options.outMd, finalReport);
    }

    const meta: ResearchMeta = {
      ok: true,
      question,
      skill: selectedSkill.name,
      leadModel,
      fastModel,
      agents: agentMetas,
      durationMs: Date.now() - startedAt,
      sourcesCount: sources.length,
      outMd: options.outMd ? resolve(options.outMd) : null,
      precomputedPortfolio,
    };

    if (options.metaJson) {
      await writeFileEnsuringDir(options.metaJson, `${JSON.stringify(meta, null, 2)}\n`);
    }

    if (options.json) {
      toOut(`${JSON.stringify({ ...meta, report: finalReport }, null, 2)}\n`);
    } else {
      toOut(finalReport);
    }
    return 0;
  } finally {
    if (!preserveWorkspace) {
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
