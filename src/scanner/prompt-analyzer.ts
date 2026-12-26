import type { PromptAnalysis, PromptVolatilityHit } from "../core/types.js";

/** CJK-aware lightweight token estimator (~1.5 tok/CJK char, ~0.25 tok/ASCII char). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    }
  }
  const rest = text.length - cjk;
  return Math.ceil(cjk * 1.5 + rest / 4);
}

const VOLATILE_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "timestamp/date", regex: /\b(?:new\s+Date|Date\.now|toISOString|datetime\.now|datetime\.utcnow|date\.today|time\.time)\s*\(/i },
  { name: "uuid/random", regex: /\b(?:randomUUID|uuid4|uuidv4|Math\.random|nanoid|cuid)\s*\(/i },
  { name: "volatile_placeholder", regex: /(?:\$\{|\{\s*)(?:now|today|current_?date|current_?time|timestamp|request_?id|trace_?id|run_?id|session_?id|user_?id|tenant_?id|org_?id|brand_?id|store_?id|seller_?id|account_?id|workspace_?id|customer_?id)\b/i },
  { name: "env_interpolation", regex: /\$\{\s*process\.env\.|\{\s*os\.environ/i },
];

export function analyzePromptText(
  rawText: string,
  opts: {
    sourceFile?: string;
    sourceLine?: number;
    hasExplicitCacheControl?: boolean;
    extraDynamicVars?: string[];
  } = {},
): PromptAnalysis {
  const bytes = Buffer.byteLength(rawText, "utf8");
  const estimatedTokens = estimateTokens(rawText);
  const lines = rawText.split(/\r?\n/);
  const totalLen = Math.max(rawText.length, 1);

  const hits: PromptVolatilityHit[] = [];
  const seenKey = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineStartOffset = lines.slice(0, i).reduce((a, l) => a + l.length + 1, 0);
    const ratio = lineStartOffset / totalLen;

    // Only flag volatile interpolations inside the prefix zone (first 75% of prompt;
    // tail-placed dynamic context in the last 25% preserves upstream prefix caching).
    if (ratio > 0.75) continue;

    for (const pat of VOLATILE_PATTERNS) {
      const m = pat.regex.exec(line);
      if (!m) continue;
      const key = `${pat.name}:${i}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      hits.push({
        pattern: pat.name,
        positionRatio: Number(ratio.toFixed(2)),
        lineOffset: i,
        snippet: line.trim().slice(0, 100),
      });
    }
  }

  // Also check explicit dynamic params interpolated early (e.g. `${storeId}`)
  if (opts.extraDynamicVars && opts.extraDynamicVars.length > 0 && hits.length === 0) {
    const dynamicRe = new RegExp(
      `(?:\\$\\{|\\{\\s*)(?:${opts.extraDynamicVars.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
    );
    for (let i = 0; i < lines.length; i++) {
      const lineStartOffset = lines.slice(0, i).reduce((a, l) => a + l.length + 1, 0);
      const ratio = lineStartOffset / totalLen;
      if (ratio > 0.6) continue;
      if (dynamicRe.test(lines[i])) {
        hits.push({
          pattern: "dynamic_param_in_prefix",
          positionRatio: Number(ratio.toFixed(2)),
          lineOffset: i,
          snippet: lines[i].trim().slice(0, 100),
        });
        break;
      }
    }
  }

  // Detect large markdown sections >= 3 KB
  const largeSections: PromptAnalysis["largeSections"] = [];
  let curHeading = "(preamble)";
  let curStart = 0;
  let curBuf: string[] = [];
  const flushSec = (endIdx: number) => {
    const body = curBuf.join("\n");
    const secBytes = Buffer.byteLength(body, "utf8");
    if (secBytes >= 3072) {
      largeSections.push({
        heading: curHeading,
        bytes: secBytes,
        estimatedTokens: estimateTokens(body),
        startLine: (opts.sourceLine ?? 1) + curStart,
        endLine: (opts.sourceLine ?? 1) + endIdx,
      });
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const hm = /^#{1,3}\s+(.+)$/.exec(lines[i].trim());
    if (hm) {
      if (curBuf.length > 0) flushSec(i - 1);
      curHeading = hm[1].trim();
      curStart = i;
      curBuf = [lines[i]];
    } else {
      curBuf.push(lines[i]);
    }
  }
  if (curBuf.length > 0) flushSec(lines.length - 1);

  // Detect exact duplicate multi-line paragraphs (>= 240 chars) inside the prompt
  const paraCounts = new Map<string, number>();
  for (const para of rawText.split(/\n{2,}/)) {
    const norm = para.trim().replace(/\s+/g, " ");
    if (norm.length >= 240) {
      paraCounts.set(norm, (paraCounts.get(norm) ?? 0) + 1);
    }
  }
  let duplicateBlockTokens = 0;
  for (const [para, count] of paraCounts) {
    if (count > 1) {
      duplicateBlockTokens += estimateTokens(para) * (count - 1);
    }
  }

  return {
    sourceFile: opts.sourceFile,
    sourceLine: opts.sourceLine,
    estimatedBytes: bytes,
    estimatedTokens,
    isDynamic: /\$\{|\{\w+\}|%s|\.format\(/.test(rawText),
    volatilePrefixHits: hits,
    hasExplicitCacheControl: Boolean(opts.hasExplicitCacheControl),
    duplicateBlockTokens,
    largeSections,
  };
}
