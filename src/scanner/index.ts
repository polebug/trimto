import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { CodeLanguage, RepoScanResult } from "../core/types.js";
import { discoverLogSources } from "./log-discovery.js";
import { scanPythonFiles } from "./py-scanner.js";
import {
  type ExportedPromptDef,
  type UnboundedToolHandler,
  extractExportedPromptsFromTs,
  scanTsFile,
} from "./ts-scanner.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  "coverage",
  ".trimto",
  "target",
  "vendor",
  ".yarn",
  ".pnpm-store",
]);

const TEST_OR_FIXTURE_RE =
  /(?:^|\/)(?:__tests__|__mocks__|fixtures?|stories|e2e|test-utils)\/|\.(?:test|spec|stories|d)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i;

const MAX_FILE_BYTES = 1_500_000;

export interface ScanRepoOptions {
  readonly includeTests?: boolean;
  readonly maxFiles?: number;
}

export function scanRepository(
  projectPath: string,
  opts: ScanRepoOptions = {},
): RepoScanResult {
  const started = performance.now();
  const root = resolve(projectPath);
  const maxFiles = opts.maxFiles ?? 50_000;

  const tsFiles: Array<{ absPath: string; relPath: string }> = [];
  const pyFiles: Array<{ absPath: string; relPath: string }> = [];
  const schemaOrConfigFiles: Array<{ absPath: string; relPath: string }> = [];
  const queryMetadataFiles: Array<{ absPath: string; relPath: string }> = [];
  const localDataFiles: Array<{ absPath: string; relPath: string }> = [];

  const languageCounts: Record<CodeLanguage, number> = { ts: 0, js: 0, py: 0 };
  let totalFiles = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > 14 || totalFiles >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (totalFiles >= maxFiles) break;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (name.startsWith(".") || IGNORED_DIRS.has(name)) continue;
        walk(join(dir, name), depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;

      const absPath = join(dir, name);
      const relPath = relative(root, absPath).replaceAll("\\", "/");
      if (!opts.includeTests && TEST_OR_FIXTURE_RE.test(relPath)) continue;

      let size = 0;
      try {
        size = statSync(absPath).size;
      } catch {
        continue;
      }
      if (size === 0 || size > MAX_FILE_BYTES) continue;

      if (/\.[cm]?tsx?$/i.test(name)) {
        tsFiles.push({ absPath, relPath });
        languageCounts.ts += 1;
        totalFiles += 1;
      } else if (/\.[cm]?jsx?$/i.test(name)) {
        tsFiles.push({ absPath, relPath });
        languageCounts.js += 1;
        totalFiles += 1;
      } else if (/\.py$/i.test(name)) {
        pyFiles.push({ absPath, relPath });
        languageCounts.py += 1;
        totalFiles += 1;
      } else if (/\.prisma$|\.sql$/i.test(name)) {
        schemaOrConfigFiles.push({ absPath, relPath });
      } else if (
        // Strictly non-secret templates & project metadata only — NEVER read `.env` / `.env.local` / `.env.production`
        /^(?:\.env\.(?:example|sample|template)|package\.json|Makefile)$/i.test(name) &&
        depth <= 3
      ) {
        queryMetadataFiles.push({ absPath, relPath });
      } else if (
        /\.(?:jsonl|ndjson|csv)$/i.test(name) &&
        /(?:log|trace|usage|telemetry|llm|ai|gen)/i.test(relPath)
      ) {
        localDataFiles.push({ absPath, relPath });
      }
    }
  };

  walk(root, 0);

  // Pass 1: collect exported prompt definitions across TS/JS files for 1-hop prompt resolution
  const exportedPrompts = new Map<string, ExportedPromptDef>();
  for (const f of tsFiles) {
    if (!/prompt|instruction|system/i.test(f.relPath)) continue;
    for (const def of extractExportedPromptsFromTs(f.absPath, f.relPath)) {
      if (!exportedPrompts.has(def.name)) exportedPrompts.set(def.name, def);
    }
  }

  // Pass 2: AST scan TS/JS files
  const callsites = [];
  const unboundedToolHandlers: UnboundedToolHandler[] = [];

  for (const f of tsFiles) {
    const res = scanTsFile(f.absPath, f.relPath, exportedPrompts);
    callsites.push(...res.callsites);
    unboundedToolHandlers.push(...res.unboundedToolHandlers);
  }

  // Pass 3: AST scan Python files
  const pyOut = scanPythonFiles(pyFiles);
  callsites.push(...pyOut.callsites);
  unboundedToolHandlers.push(...pyOut.unboundedToolHandlers);

  // Pass 4: Zero-secret log-source & query-entrypoint auto-discovery
  const logSources = discoverLogSources(
    [...tsFiles, ...pyFiles, ...schemaOrConfigFiles],
    localDataFiles,
    queryMetadataFiles,
  );

  // Stable deterministic ordering
  callsites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  return {
    schemaVersion: "trimto.scan.v1",
    scannedAt: new Date().toISOString(),
    projectPath: root,
    filesScanned: totalFiles,
    languageCounts,
    pythonScannerMode: pyOut.mode,
    callsites,
    logSources,
    toolHandlersWithUnboundedOutput: unboundedToolHandlers,
    elapsedMs: Math.round(performance.now() - started),
  };
}
