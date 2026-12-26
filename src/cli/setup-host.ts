import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type HostClient = "claude" | "codex" | "agy";

export interface SetupHostResult {
  readonly installedSkills: Array<{ client: HostClient; path: string }>;
  readonly mcpCliCommands: string[];
  readonly mcpConfigSnippet: string;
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

  const mcpCliCommands = [
    "claude mcp add trimto -- npx -y github:polebug/trimto mcp   # Claude Code",
    "codex mcp add trimto -- npx -y github:polebug/trimto mcp    # Codex CLI",
  ];

  const mcpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        trimto: {
          command: "npx",
          args: ["-y", "github:polebug/trimto", "mcp"],
        },
      },
    },
    null,
    2,
  );

  return { installedSkills, mcpCliCommands, mcpConfigSnippet };
}
