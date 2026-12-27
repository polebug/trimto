import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectInstalledAgents, findBinaryOnPath } from "../agent/launcher.js";
import { findChromeExecutable } from "../report/pdf.js";

export type HostClient = "claude" | "codex" | "agy";

export interface SetupHostResult {
  readonly installedSkills: Array<{ client: HostClient; path: string }>;
  readonly mcpCliCommands: string[];
  readonly mcpConfigSnippet: string;
  readonly environment: {
    readonly nodeVersion: string;
    readonly globalTrimtoBin: string | null;
    readonly chromeBin: string | null;
    readonly detectedAgents: HostClient[];
  };
}

function findBundledSkill(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../skills/trimto/SKILL.md"),
    resolve(here, "../../src/skills/trimto/SKILL.md"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("Bundled SKILL.md not found; run `npm run build` first.");
}

export function setupHostIntegrations(opts: {
  readonly projectPath: string;
  readonly clients: HostClient[];
  readonly scope: "project" | "user";
}): SetupHostResult {
  const srcSkill = findBundledSkill();
  const baseDir = opts.scope === "user" ? homedir() : resolve(opts.projectPath);
  const installedSkills: Array<{ client: HostClient; path: string }> = [];

  const targetByClient: Record<HostClient, string> = {
    claude: resolve(baseDir, ".claude/skills/trimto/SKILL.md"),
    codex: resolve(baseDir, ".codex/skills/trimto/SKILL.md"),
    agy: resolve(baseDir, ".agents/skills/trimto/SKILL.md"),
  };

  for (const client of opts.clients) {
    const dest = targetByClient[client];
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(srcSkill, dest);
    installedSkills.push({ client, path: dest });
  }

  const globalTrimtoBin = findBinaryOnPath("trimto");
  const mcpCmd = globalTrimtoBin ? "trimto mcp" : "npx -y github:polebug/trimto mcp";

  const mcpCliCommands = [
    `claude mcp add trimto -- ${mcpCmd}   # Claude Code`,
    `codex mcp add trimto -- ${mcpCmd}    # Codex CLI`,
    `agy mcp add trimto -- ${mcpCmd}      # agy CLI`,
  ];

  const mcpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        trimto: globalTrimtoBin
          ? { command: "trimto", args: ["mcp"] }
          : { command: "npx", args: ["-y", "github:polebug/trimto", "mcp"] },
      },
    },
    null,
    2,
  );

  return {
    installedSkills,
    mcpCliCommands,
    mcpConfigSnippet,
    environment: {
      nodeVersion: process.version,
      globalTrimtoBin,
      chromeBin: findChromeExecutable(),
      detectedAgents: detectInstalledAgents().map((a) => a.kind),
    },
  };
}
