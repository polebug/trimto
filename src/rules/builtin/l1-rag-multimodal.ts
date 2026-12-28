import { type TrimToRule, defineRule } from "../types.js";
import {
  cashEventsOf,
  extractCallArgsSlice,
  extractLoopScopeInfo,
  featureKeyForCallsite,
  findMatchLine,
  makePoolFinding,
  readProjectSource,
  spendForFeature,
  stripCodeComments,
  sumMicroUsd,
} from "./helpers.js";

/**
 * Remaining L1 Retrieval, RAG & Multimodal Architecture Rules (7 rules):
 * L1-16, L1-17, L1-18, L1-19, L1-20, L1-21, L1-22.
 */

export const l116RagChunkOverlapDedup: TrimToRule = defineRule({
  ruleId: "L1-16",
  rootKey: "rag_chunk_overlap_dedup",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "High RAG Chunk Overlap Injecting Duplicate Source Spans",
      mechanism:
        "Configuring `chunkOverlap >= 25%` of `chunkSize` causes adjacent retrieved chunks to repeat large spans of identical source text inside the same prompt.",
      actionSummary:
        "Reduce chunk overlap to 10–15% or merge adjacent overlapping chunks from the same document before injecting into the prompt.",
      steps: [
        "Merge adjacent chunks sharing the same `documentId` and overlapping byte/character ranges before prompt assembly",
        "Verify citation accuracy and retrieval recall on `trimto bench`",
      ],
      verifyNote: "Preserve section headings and source boundaries when deduplicating overlapping chunks.",
    },
    zh: {
      title: "RAG 分块重叠过高导致相同原文在单次请求中重复注入",
      mechanism:
        "`chunkOverlap` 达到 `chunkSize` 的 25% 以上时，相邻检索片段会把大段相同原文重复拼进同一个 Prompt。",
      actionSummary: "将分块重叠度下调至 10%–15%，或在注入 Prompt 前合并来自同一文档的重叠相邻片段。",
      steps: [
        "组装 RAG 上下文前，按文档 ID 与偏移区间合并相邻重叠的文本片段",
        "在 `trimto bench` 核验跨段衔接、引用边界与问答准确率",
      ],
      verifyNote: "架构优化（L1）— 合并重叠段时保留章节标题和来源引用。",
    },
  },
  falsePositiveGuards: [
    "Requires BOTH explicit numeric `chunkSize` and `chunkOverlap` where `chunkOverlap / chunkSize >= 0.25`",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const sizeM = /(?:chunkSize|chunk_size)\s*[:=]\s*(\d[\d_]*)/.exec(src);
      const ovM = /(?:chunkOverlap|chunk_overlap)\s*[:=]\s*(\d[\d_]*)/.exec(src);
      if (!sizeM || !ovM) continue;
      const size = Number(sizeM[1]!.replace(/_/g, ""));
      const overlap = Number(ovM[1]!.replace(/_/g, ""));
      if (!(size > 0 && overlap / size >= 0.25)) continue;

      const line = findMatchLine(src, /(?:chunkOverlap|chunk_overlap)\s*[:=]/);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l116RagChunkOverlapDedup,
          featureKey: fk,
          title: `RAG splitter chunkOverlap (${overlap}) is ${Math.round((overlap / size) * 100)}% of chunkSize (${size})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: line > 0 ? line : cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line > 0 ? line : cs.line} (chunkSize=${size}, chunkOverlap=${overlap})`],
          formula: "rag_chunk_overlap_ratio_ge_25pct",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l117RagRetrievalOverfetch: TrimToRule = defineRule({
  ruleId: "L1-17",
  rootKey: "rag_retrieval_overfetch",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Unbounded RAG Retrieval Overfetch (`topK >= 20` Without Score Threshold)",
      mechanism:
        "Injecting a fixed `topK >= 20` vector chunks without a similarity score threshold or token budget fills context with low-relevance passages on every query.",
      actionSummary:
        "Add a similarity threshold or token budget cap (and optionally rerank down to top 5–8 chunks) and benchmark retrieval recall.",
      steps: [
        "Filter retrieved chunks by a calibrated minimum score threshold and context token budget",
        "Validate Recall@K and answer accuracy on `trimto bench` (some unquoted chunks still help rule out wrong answers)",
      ],
      verifyNote: "Requires `trimto bench` — never lower `topK` blindly without checking answer recall.",
    },
    zh: {
      title: "RAG 固定拉取过多片段（`topK >= 20` 且无相关性阈值或预算上限）",
      mechanism:
        "每次检索固定把 20 条以上向量片段全部塞进 Prompt 且没有相似度阈值或 Token 上限，会带入大量低相关噪声。",
      actionSummary: "增加相关性得分阈值或上下文 Token 上限（配合重排精选前 5–8 条），并用 `trimto bench` 验证召回。",
      steps: [
        "为向量检索增加最低相似度阈值与注入上下文的 Token 预算上限",
        "在 `trimto bench` 核对 Recall@K 与答案质量（避免误删用于排除干扰项的证据）",
      ],
      verifyNote: "架构优化（L1）— 需实测任务准确率，不盲目硬砍 `topK`。",
    },
  },
  falsePositiveGuards: [
    "Requires explicit `topK`/`top_k`/`match_count`/`k` >= 20 in retrieval code with no score threshold (`minScore`/`scoreThreshold`/`similarity_threshold`) or reranker",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const m = /\b(?:topK|top_k|match_count|n_results)\s*[:=]\s*(\d+)/.exec(src);
      if (!m) continue;
      const k = Number(m[1]!);
      if (k < 20) continue;
      const hasGuard = /minScore|scoreThreshold|similarity_threshold|min_similarity|rerank/i.test(src);
      if (hasGuard) continue;

      const line = findMatchLine(src, /\b(?:topK|top_k|match_count|n_results)\s*[:=]\s*\d+/);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l117RagRetrievalOverfetch,
          featureKey: fk,
          title: `RAG retrieval fetches topK=${k} chunks without score threshold or reranker (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: line > 0 ? line : cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line > 0 ? line : cs.line} (topK=${k}, no scoreThreshold/reranker)`],
          formula: "rag_overfetch_topk_ge_20_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l118RagMissingReranker: TrimToRule = defineRule({
  ruleId: "L1-18",
  rootKey: "rag_missing_reranker",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Large Vector Candidate Pool Sent Directly to Main LLM Without Reranker",
      mechanism:
        "Sending 15+ dense-vector candidates directly into an expensive flagship LLM forces the main model to sift through noisy chunks that a cheap cross-encoder reranker can filter first.",
      actionSummary:
        "Evaluate a fast reranker stage (e.g., Cohere Rerank / BGE cross-encoder) to narrow 15–30 candidates down to the top 5–8 before the main LLM.",
      steps: [
        "Insert a reranker step between coarse vector search and prompt assembly",
        "Measure net cost (including reranker fee + latency) and Recall@K in `trimto bench`",
      ],
      verifyNote: "Requires `trimto bench` deducting reranker cost and checking p95 latency + recall.",
    },
    zh: {
      title: "向量粗排结果直接全量送入主模型，缺少 Reranker 精排",
      mechanism:
        "将 15 条以上向量粗排候选直接塞给昂贵主模型，让主模型承担筛选噪声的成本。轻量级精排模型可先筛出最相关的少数片段。",
      actionSummary: "评估在粗排和主模型之间加入 Reranker 精排层，将候选压缩到高相关的前 5–8 条。",
      steps: [
        "在向量检索后增加跨编码器 Reranker（如 Cohere Rerank / BGE）过滤低相关片段",
        "在 `trimto bench` 扣除精排费用与延迟后验证 Recall@K 和最终答案质量",
      ],
      verifyNote: "架构优化（L1）— 需扣除 Reranker 自身开销与延迟。",
    },
  },
  falsePositiveGuards: [
    "Requires BOTH vector search call (`queryVectors`/`similaritySearch`/`match_documents`/`pinecone`/`qdrant`/`pgvector`) AND `topK >= 15` with no `rerank` call in the file",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const isVectorSearch = /similaritySearch|match_documents|queryVectors|vectorStore|pinecone|qdrant|weaviate|chroma|pgvector/i.test(src);
      if (!isVectorSearch) continue;
      if (/rerank|CrossEncoder|cohere\.rerank/i.test(src)) continue;
      const m = /\b(?:topK|top_k|match_count|limit)\s*[:=]\s*(\d+)/.exec(src);
      if (!m || Number(m[1]!) < 15) continue;

      const line = findMatchLine(src, /similaritySearch|match_documents|queryVectors|vectorStore|pinecone|qdrant/i);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l118RagMissingReranker,
          featureKey: fk,
          title: `Vector search sends ${m[1]} candidates straight to LLM without reranker (${cs.file}:${line})`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: line > 0 ? line : cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line > 0 ? line : cs.line} (vector retrieval top=${m[1]} without reranker)`],
          formula: "rag_missing_reranker_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l119RedundantEmbeddingCalls: TrimToRule = defineRule({
  ruleId: "L1-19",
  rootKey: "redundant_embedding_calls",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D5_RETRIES_BATCHING",
  providers: ["all"],
  copy: {
    en: {
      title: "Per-Item Uncached Embedding Calls Inside a Loop",
      mechanism:
        "Calling single-item `embed()` / `embeddings.create()` inside a loop without batching (`embedMany`) or caching by `(model, dimensions, textHash)` multiplies network overhead and recomputes identical vectors.",
      actionSummary:
        "Batch with `embedMany` / array input and cache deterministic embeddings keyed by `(model, dimensions, textHash)`.",
      steps: [
        "Replace per-item `embed()` inside loops with batched `embedMany()` or array `input`",
        "Cache computed embeddings keyed by `(model, dimensions, preprocessVersion, sha256(text))`",
      ],
      verifyNote: "Exact same vectors when model, dimensions, and text preprocessing version match.",
    },
    zh: {
      title: "循环内逐条调用无缓存的 Embedding 接口",
      mechanism:
        "在循环里逐条调用单次 `embed()` / `embeddings.create()` 且未按文本哈希缓存，既放大网络请求次数，又反复重算相同文本的向量。",
      actionSummary: "改用批量 `embedMany` / 数组输入，并按 `(模型, 维度, 文本哈希)` 缓存已有向量。",
      steps: [
        "将循环内的单条 `embed()` 合并为批量 `embedMany()` 或数组参数调用",
        "按 `(model, dimensions, 预处理版本, textHash)` 缓存复用向量结果",
      ],
      verifyNote: "模型、维度和预处理一致时向量完全等价。",
    },
  },
  falsePositiveGuards: [
    "Requires single-item `embed(` or `embeddings.create(` inside a `for`/`while`/`.map` loop without `embedMany` or cache lookup",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      if (/embedMany\s*\(/.test(src)) continue;
      const pat = /(?:for\s*\([^)]*\)|for\s+\w+\s+in\s+[^\n:]+:|while\s*\([^)]*\))[\s\S]{0,260}(?:await\s+embed\s*\(|embeddings\.create\s*\()/;
      const line = findMatchLine(src, pat);
      if (line < 0) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l119RedundantEmbeddingCalls,
          featureKey: fk,
          title: `Per-item embedding call inside loop without embedMany/batching (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (single-item embed inside loop)`],
          formula: "per_item_embedding_loop_pool",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l120ControlledSemanticCache: TrimToRule = defineRule({
  ruleId: "L1-20",
  rootKey: "controlled_semantic_cache",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D1_CACHE",
  providers: ["all"],
  copy: {
    en: {
      title: "High-Volume Single-Turn Route Eligible for Scoped Semantic Caching",
      mechanism:
        "High-volume single-turn FAQ, classification, or extraction routes often answer recurring semantically identical queries from scratch on every request.",
      actionSummary:
        "Evaluate a tenant-, permission-, and data-version-scoped semantic cache with strict verification before returning cached responses.",
      steps: [
        "Partition cache keys strictly by `(tenantId, role/permissionScope, kbVersion, modelId)`",
        "Measure net savings (deducting embedding + vector lookup + miss overhead) and false-hit rate in `trimto bench`",
      ],
      verifyNote: "Requires strict tenant/version isolation and `trimto bench` false-hit testing.",
    },
    zh: {
      title: "高频单轮问答/分类接口可评估受控语义缓存（Semantic Cache）",
      mechanism:
        "高频单轮 FAQ、分类或提取接口经常反复收到语义高度一致的请求，每次都重新调大模型生成会累积可观费用。",
      actionSummary: "评估按租户、权限与知识库版本严格隔离的受控语义缓存，并通过 `trimto bench` 验证误命中率。",
      steps: [
        "缓存键必须严格包含 `(租户 ID, 权限范围, 数据/知识库版本, 模型)`，杜绝跨租户串答",
        "扣除 Embedding、检索与校验成本后，在 `trimto bench` 评估净收益与误命中率",
      ],
      verifyNote: "架构优化（L1）— 必须具备租户与数据时效隔离，不可裸用相似度直接返回。",
    },
  },
  falsePositiveGuards: [
    "Requires >=100 single-turn calls (median <=1 step/trace) with stable short outputs (median <=300 out-tok) and >=$10 window spend",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const cash = cashEventsOf(g);
      if (cash.length < 100) continue;
      const spend = sumMicroUsd(cash);
      if (spend < 10_000_000) continue;
      const uniqueTraces = new Set(cash.map((e) => e.event.traceId ?? e.event.eventId)).size;
      const avgSteps = cash.length / Math.max(1, uniqueTraces);
      const avgOut = cash.reduce((s, e) => s + e.event.outputTokens, 0) / cash.length;
      if (avgSteps > 1.3 || avgOut > 300) continue;

      out.push(
        makePoolFinding({
          rule: l120ControlledSemanticCache,
          featureKey: g.featureKey,
          title: `High-volume single-turn route (${cash.length} calls, avg ${Math.round(avgOut)} out-tok) — scoped semantic cache candidate`,
          severity: "low",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${cash.length} single-turn calls, avg ${avgSteps.toFixed(1)} steps/run, avg ${Math.round(avgOut)} out-tok`],
          formula: "high_volume_single_turn_semantic_cache_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l121GeminiAgenticVideoMode: TrimToRule = defineRule({
  ruleId: "L1-21",
  rootKey: "gemini_agentic_video_mode",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["google"],
  copy: {
    en: {
      title: "Static Full-Frame Gemini Video Analysis Eligible for Agentic Video Mode",
      mechanism:
        "Sending long videos to Gemini in static high-resolution full-frame mode bills every frame across the entire duration even when only a targeted moment or event needs inspection.",
      actionSummary:
        "Benchmark Gemini Agentic Video (`agentic` / `auto` mode) vs. static full-frame sampling, including tool-use and thinking tokens.",
      steps: [
        "Compare total cost of `static(frames + audio)` vs. `agentic(initial + inspect + toolUse + thinking)` on real videos",
        "Verify recall on brief visual events in `trimto bench` before switching",
      ],
      verifyNote: "Requires `trimto bench` accounting for agentic tool-use + thinking tokens and brief-event recall.",
    },
    zh: {
      title: "长视频静态全帧送入 Gemini（可评估 Agentic Video 模式）",
      mechanism:
        "以静态高分辨率全量抽帧方式把长视频传给 Gemini，哪怕只定位某几个片段也要按整段视频帧数计费。",
      actionSummary: "对比 Gemini Agentic Video 模式与静态全帧模式的总成本（计入工具与思考 Token）及短事件召回率。",
      steps: [
        "在真实长视频样本上完整对比 `static(帧+音频)` 与 `agentic(初扫+定点查看+工具+思考)` 的总费用",
        "在 `trimto bench` 确认短暂视觉事件的召回率无退化",
      ],
      verifyNote: "架构优化（L1）— 必须把 agentic 产生的 toolUse 和 thinking 费用计入总账对比。",
    },
  },
  falsePositiveGuards: [
    "Requires BOTH Gemini model/SDK usage AND video MIME/input (`video/mp4`, `videoMetadata`, `video_metadata`) with static high resolution and no `agentic` mode",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const isGemini = /gemini|@google\/genai|google-genai/i.test(src);
      const hasVideo = /video\/mp4|video\/webm|videoMetadata|video_metadata/i.test(src);
      if (!isGemini || !hasVideo) continue;
      if (/agentic/i.test(src)) continue;

      const line = findMatchLine(src, /video\/mp4|video\/webm|videoMetadata|video_metadata/i);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l121GeminiAgenticVideoMode,
          featureKey: fk,
          title: `Gemini static video input without Agentic Video evaluation (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: line > 0 ? line : cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line > 0 ? line : cs.line} (Gemini static video input)`],
          formula: "gemini_agentic_video_candidate_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l122DuplicateMultimodalReupload: TrimToRule = defineRule({
  ruleId: "L1-22",
  rootKey: "duplicate_multimodal_reupload",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Repeated Multimodal Document / PDF / Video Processing Across Queries",
      mechanism:
        "Sending the same PDF, image, or video into separate multimodal LLM calls per question re-bills full visual/document token extraction every time.",
      actionSummary:
        "Extract structured text/metadata once (or cache the multimodal prefix) when running multiple queries against the same document.",
      steps: [
        "Cache extracted document text/layout once per `(documentHash, extractionVersion)` for repeated Q&A",
        "Keep visual detail for pages requiring layout, chart, or OCR fidelity (verify on `trimto bench`)",
      ],
      verifyNote: "Files API references reduce upload bandwidth but still bill model input tokens unless cached or pre-extracted.",
    },
    zh: {
      title: "同一份多模态文档（PDF / 图片 / 视频）被重复送入模型解析",
      mechanism:
        "围绕同一份 PDF、图片或视频发起多次查询时，若每次都把原始多模态文件重新送进模型，会反复支付高额多模态输入 Token 费用。",
      actionSummary: "按文档哈希预先抽取一次结构化内容（或放进可缓存前缀），避免多轮重复解析同一文档。",
      steps: [
        "对重复问答的文档按 `(文件哈希, 抽取版本)` 缓存预处理结果",
        "涉及图表、排版或小字 OCR 的页面保留原图视觉核验，在 `trimto bench` 验证准确率",
      ],
      verifyNote: "注意：Files API 仅省上传带宽，不免除模型输入 Token 计费。",
    },
  },
  falsePositiveGuards: [
    "Requires multimodal PDF/image/video input (`application/pdf`, `image_url`, `file_data`) inside a loop",
    "Verifies at least one multimodal asset reference is loop-invariant (skips loops processing a different document/image per iteration)",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      if (cs.loopKind !== "item_loop") continue;
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const loop = extractLoopScopeInfo(src, cs.line, cs.language);
      const callArgs = extractCallArgsSlice(src, cs.line, cs.language, cs.operation) ?? loop.loopBodySlice;
      const hasMultimodal =
        /application\/pdf|image_url|fileData|file_data|mimeType\s*:\s*['"](?:application\/pdf|image\/|video\/)|mime_type\s*[:=]\s*['"](?:application\/pdf|image\/|video\/)/i.test(
          callArgs,
        );
      if (!hasMultimodal) continue;

      // Extract candidate asset expressions strictly from multimodal blocks/fields and verify loop-invariance
      const assetExprs: string[] = [];
      const mmBlockRe =
        /\{[^{}]{0,240}(?:application\/pdf|image_url|fileData|file_data|mimeType\s*:\s*['"](?:application\/pdf|image\/|video\/)|mime_type\s*[:=]\s*['"](?:application\/pdf|image\/|video\/)|['"]?type['"]?\s*:\s*['"](?:image|file)['"])[^{}]{0,240}\}/gi;
      const blocks = [...callArgs.matchAll(mmBlockRe)].map((m) => m[0]);
      // Also inspect inner `{ url: ... }` objects nested inside `image_url: { url: ... }`
      for (const m of callArgs.matchAll(/(?:['"]?)(?:image_url|fileData|file_data)(?:['"]?)\s*[:=]\s*(\{[^{}]{0,240}\})/gi)) {
        blocks.push(m[1]!);
      }

      for (const block of blocks) {
        for (const m of block.matchAll(
          /(?:['"]?)(?:url|fileUri|file_uri|fileData|file_data|image_url|image|data)(?:['"]?)\s*[:=]\s*([^,}\])\n]+)/g,
        )) {
          const expr = m[1]!.trim();
          if (!expr || expr.startsWith("{") || expr.startsWith("[")) continue;
          assetExprs.push(expr);
        }
      }

      if (assetExprs.length === 0) continue;
      const hasInvariantAsset = assetExprs.some((expr) => loop.isLoopInvariantExpr(expr));
      if (!hasInvariantAsset) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l122DuplicateMultimodalReupload,
          featureKey: fk,
          title: `Multimodal document/media passed repeatedly inside item loop (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (multimodal input inside item_loop)`],
          formula: "repeated_multimodal_processing_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const L1_RAG_MULTIMODAL_RULES: readonly TrimToRule[] = [
  l116RagChunkOverlapDedup,
  l117RagRetrievalOverfetch,
  l118RagMissingReranker,
  l119RedundantEmbeddingCalls,
  l120ControlledSemanticCache,
  l121GeminiAgenticVideoMode,
  l122DuplicateMultimodalReupload,
];
