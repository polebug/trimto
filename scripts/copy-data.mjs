import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const copies = [
  ["src/data/prices.json", "dist/src/data/prices.json"],
  ["src/skills/trimto/SKILL.md", "dist/src/skills/trimto/SKILL.md"],
  ["scripts/py_ast_scan.py", "dist/scripts/py_ast_scan.py"],
];

for (const [srcRel, dstRel] of copies) {
  const src = resolve(root, srcRel);
  const dst = resolve(root, dstRel);
  if (!existsSync(src)) continue;
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

const cliBin = resolve(root, "dist/src/cli/index.js");
if (existsSync(cliBin)) {
  try {
    chmodSync(cliBin, 0o755);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}
