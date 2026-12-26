# TrimTo

> **面向 AI 工程代码库（TypeScript/JS & Python）的本地优先 LLM 降本诊断与成本-质量回放验证工具** —— 纯确定性 CLI + 只读 MCP Server + **Claude Code / Codex CLI / `agy`** 官方 Skill。

TrimTo 不入侵生产网关、不绑定托管 SaaS，用零 LLM 成本的确定性引擎打通三段闭环：

1. **钱花在哪**：AST 扫描工程代码（TS/JS & Python）并交叉关联运行日志（JSONL/CSV、OpenTelemetry `gen_ai.*`、Langfuse、PostHog `$ai_generation`、Helicone），按 **业务模块 / `functionId`、模型、Token 构成** 和精确 **`file:line`** 拆账。
2. **哪里多花了钱 & 怎么改**：`D1`–`D7` 七大确定性检测器定位 Prompt 缓存失效、缺少 `cacheControl`、1h TTL 误用、冷历史反复缓存写入、多步 Agent 失控循环、工具超大输出放大、全量工具 Schema 膨胀、旗舰模型错配、嵌套重试风暴、长上下文阶梯涨价与遥测盲区。
3. **改完省多少 & 质量掉没掉**：`trimto bench` 将真实回放 A/B 实验直接绑定到每条诊断根因（`targetRootKey`），执行确定性断言（`json_schema`、`tool_called`、`custom_command`）与**核心用例硬否决**（`IMPROVED` / `NEUTRAL_OR_TRADEOFF` / `REGRESSED` / `INCOMPLETE`）。通过 `--bench <path>` 将实测结论回填至**同一份四段式矢量 A4 PDF 终版报告**，逐条更新状态为 **`已实测 · 可行` / `已实测 · 拦截` / `待实测` / `无需回放`**。

---

## 快速上手（Node >= 22.18）

```bash
# 1. 零配置离线演示（TS + Python + 合成运行日志 + 根因绑定回放验收）
npx trimto demo --lang zh --out demo-report.zh.pdf

# 2. 诊断你的 AI 工程（权限优先：扫描代码与日志源 → 询问授权接入运行指标/账单 → 合并分析；仅在拒绝或无日志时降级为静态分析）
npx trimto audit .
npx trimto audit . --traces traces.csv --lang zh --share -o report.zh.pdf
npx trimto audit . --static  # 显式跳过日志询问，仅做静态代码扫描

# 3. 生成并运行绑定诊断项的回放 A/B 验收
npx trimto init .
npx trimto bench .

# 4. 将全部实测结果合并回同一份终版诊断 + 验收 PDF 报告
npx trimto audit . --traces traces.csv --bench .trimto/runs --lang zh -o final-report.zh.pdf
```

## 在 Claude Code / Codex CLI / `agy` 中使用

```bash
npx trimto setup-host --all
```

装好后在对话中直接说「用 TrimTo 扫描这个项目哪里 LLM 费钱」，宿主工具会：
1. 先调用 `scan_repo` 只读扫描代码调用点与已有日志/指标源（绝不静默碰密钥或线上库）；
2. **立刻先向你申请访问运行指标/日志的权限**（展示只读、不含 Prompt 原文的导出命令，或询问你是否已有账单 CSV/JSONL）；
3. 获得授权后结合 **代码 + 运行日志** 出具完整账单报告；**仅在你不同意或暂无运行数据时，才降级做纯静态代码分析**；
4. 对涉及模型/上下文/工具裁剪的候选方案配置 `targetRootKey` 与方案说明跑 `trimto bench`，并通过 `--bench` 生成终版统一验收报告，只上线被实测证明**省钱且不降质**的改动。

## 自定义模型单价与隐私保障

- 内置 Anthropic、OpenAI、Google Gemini、DeepSeek 公开 API 单价（含 5m/1h 缓存写入与 200k/272k 长上下文阶梯加价）；内部网关自定义模型名可在 `~/.config/trimto/prices.json` 覆盖，或直接沿用导出日志中的权威 `cost_usd`。
- 100% 本地运行，零数据上传，绝不静默读取 `.env`；内置 `--share` 一键脱敏（隐藏仓库名、文件路径、模块名、Trace/用例 ID），方便公开技术案例分享。

## 开源协议

Apache-2.0 — 详见 [LICENSE](./LICENSE)。
