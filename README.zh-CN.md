# TrimTo

> **面向 AI 工程代码库（TypeScript/JS & Python）的本地优先 LLM 降本诊断与成本-质量回放验证工具** —— 纯确定性 CLI + 只读 MCP Server + **Claude Code / Codex CLI / `agy`** 官方 Skill。

[English](./README.md)

TrimTo 不入侵生产网关、不绑定托管 SaaS，用零 LLM 成本的确定性引擎在本地打通三段闭环：

1. **钱花在哪**：将代码里的 LLM 调用点（精确到 `file:line`）与运行日志交叉关联，按业务模块 / `functionId`、模型、Token 构成拆账。
2. **哪里多花了钱 & 怎么改**：`D1`–`D7` 七大确定性检测器定位 Prompt 缓存失效、缺少 `cacheControl`、1h TTL 误用、冷历史反复缓存写入、多步 Agent 失控循环、工具超大输出放大、全量工具 Schema 膨胀、旗舰模型错配、嵌套重试风暴、长上下文阶梯涨价与遥测盲区。
3. **改完省多少 & 质量掉没掉**：**双门禁验证闭环** —— **门禁 1（`trimto replay`，\$0 LLM 费用）**在 3–7 天真实时序会话上运行有状态前缀缓存 + TTL 状态机，抓出单样本 bench 看不见的热窗前缀失效反贵和 `\$0/天` 伪优化；**门禁 2（`trimto bench`）**在真实模型上跑核心用例硬否决守住质量底线，最终合流至**同一份四段式矢量 A4 PDF 终版报告**（`已实测 · 可行` / `已实测 · 拦截` / `待实测` / `无需回放`）。

---

## 核心工作流（权限优先）

TrimTo 绝不静默读取 `.env` 密钥，也绝不未经同意连接数据库或监控平台。每次诊断都严格按以下 5 步执行：

```text
1. 扫描代码（TS/JS & Python AST 盘点全部 LLM 调用点）
       │
       ▼
2. 识别日志源（DB 账单表 / OTel / Langfuse / PostHog / Gateway / 本地日志）
       │
       ▼
3. 寻找日志的查询入口（定位仓库内 DB client、查询脚本、SDK 初始化与 .env.example 变量名，不读密钥）
       │
       ▼
4. 请求用户授权访问日志（只读、仅数值 token/费用，不含 prompt 原文）
       ├── 同意 ──────────────────────────────► 按查询入口导出日志 → 【日志 + 代码联合分析】
       └── 不同意 ─┬─ 提供日志文件 / 直接粘贴 log 文本 ──► 【日志 + 代码联合分析】
                   └─ 不提供任何日志 ───────────────────► 【仅静态代码分析】
       │
       ▼
5. 上线前双门禁验证 ──► 输出同一份终版 A4 PDF 报告
       ├── 门禁 1：多日时序账单回放（`trimto replay`，\$0 LLM 费用 · 5m/1h 缓存 TTL 状态机 + 基线拟合校验）
       └── 门禁 2：语义质量回放（`trimto bench`，真实 LLM + 核心用例硬否决）
```

---

## 快速上手

> 环境要求：**Node.js >= 22.18**。

### 方式 A — 在 Claude Code / Codex CLI / `agy` 中使用（推荐）

由 Coding Agent 驱动完整闭环：扫描代码 → 定位查询入口 → 请求日志授权 → 自动编写贴合你仓库业务的回放用例并验证 → 生成终版 PDF。

**1. 安装 Skill 并注册只读 MCP Server：**

```bash
# 在项目中安装 TrimTo Skill（自动写入 .claude / .codex / .agents）
npx -y github:polebug/trimto setup-host --all

# 注册只读 MCP Server
claude mcp add trimto -- npx -y github:polebug/trimto mcp   # Claude Code
codex mcp add trimto -- npx -y github:polebug/trimto mcp    # Codex CLI
```

<details>
<summary>手动 MCP JSON 配置（适用于 agy / Cursor / Windsurf）</summary>

```json
{
  "mcpServers": {
    "trimto": {
      "command": "npx",
      "args": ["-y", "github:polebug/trimto", "mcp"]
    }
  }
}
```
</details>

**2. 在你的 AI 工程里直接对话触发：**

> 「用 TrimTo 扫描这个仓库哪里 LLM 费钱。」

Agent 会自动先扫代码、列出发现的日志源与查询入口，并停下来向你申请授权（同意则导出只读数值日志做联合分析；不同意则可让你提供日志文件/直接粘贴 log 文本，或降级为纯静态代码分析）。

---

### 方式 B — 独立 CLI 使用（交互式引导）

在你的代码库根目录执行一条命令即可：

```bash
npx -y github:polebug/trimto audit . --lang zh
```

CLI 会按 4 步交互式引导你完成诊断：
1. 扫描 TS/JS & Python 代码库中的 LLM 调用点；
2. 展示自动发现的运行日志源及其查询入口；
3. 请你选择授权方式：
   - `[1]` **同意授权**：打印基于已发现入口生成的只读导出命令（仅数值列、零 Prompt 原文），导出后做 **日志 + 代码联合分析**；
   - `[2]` **不同意直连**：输入本地日志文件路径，或输入 `paste` 直接粘贴 CSV / JSONL / OTel 日志文本 → 同样做 **日志 + 代码联合分析**；
   - `[3]` **不同意 / 暂无日志**：执行 **纯静态代码分析**；
4. 输出矢量 A4 PDF 报告至 `.trimto/reports/audit-<timestamp>.pdf`。

后续如需对模型/缓存/压缩/窗口/步数策略做上线前**双门禁验证**：

```bash
npx -y github:polebug/trimto init . --traces traces.csv                                # 生成 trimto-replay.yaml 与 trimto.yaml
# 门禁 1（$0 LLM 费用）：回放 3-7 天真实会话流，验证净省钱且无热窗前缀失效反贵
npx -y github:polebug/trimto replay . --traces traces.csv
# 门禁 2（质量验收）：按业务补充 .trimto/cases.jsonl，验证核心用例零退化
npx -y github:polebug/trimto bench . --traces traces.csv
# 将两道门禁结果合并回同一份终版 PDF 报告
npx -y github:polebug/trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs --lang zh -o final-report.zh.pdf
```

> **不想连自己的仓库，想 10 秒先看报告效果？（离线 Demo，零 API Key）**
> ```bash
> npx -y github:polebug/trimto demo --lang zh -o trimto-demo.zh.pdf
> ```

---

## 常用命令与参数速查

| 命令 / 参数 | 说明 |
|---|---|
| `trimto audit [path]` | 权限优先交互式诊断（日志 + 代码联合分析，或降级静态分析）并输出 A4 PDF |
| `trimto scan [path]` | 只读 AST 盘点 LLM 调用点、日志源与查询入口 |
| `trimto init [path]` | 生成 `trimto-replay.yaml`（多日账单回放）、`trimto.yaml` 与 `.trimto/cases.jsonl` 模板 |
| `trimto replay [path] --traces <file>` | 门禁 1（\$0 LLM 费用）：多日有状态前缀缓存 + TTL 时序账单回放与基线拟合校验 |
| `trimto bench [path]` | 门禁 2：隔离语义质量回放 A/B 验收 + 核心用例硬否决 |
| `trimto setup-host --all` | 安装 Claude Code / Codex CLI / `agy` Skill 并打印 MCP 注册命令 |
| `trimto demo -o demo.pdf` | 离线多语言示例项目 + 合成日志 + 根因绑定回放验收 |
| `--traces <file>` | 直接指定已导出的日志文件（JSONL / CSV / OTel `gen_ai.*` / Langfuse / PostHog / Helicone） |
| `--replay <path>` | 将 `trimto replay` 产出的 `result.json` 或 `.trimto/replays` 目录合并进终版报告 |
| `--bench <path>` | 将 `trimto bench` 产出的 `result.json` 或 `.trimto/runs` 目录合并进同一份终版报告 |
| `--static` | 跳过交互式授权询问，直接执行纯静态代码扫描 |
| `--share` | 一键脱敏（隐藏仓库名、文件路径、模块名、Trace/用例 ID），便于公开分享 |
| `--lang <en\|zh>` | 报告语言（默认 `en`） |
| `-o, --out <path>` | 指定输出文件路径（`.pdf` / `.md` / `.html` / `.json`） |

---

## 支持范围、自定义单价与隐私保障

- **代码库**：TypeScript/JavaScript（Vercel AI SDK、OpenAI SDK、Anthropic SDK、Google GenAI / Vertex）与 Python（`openai`、`anthropic`、`google-genai`、`litellm`、`langchain`/`langgraph`、`pydantic-ai`）。
- **运行日志**：自动识别 CSV / JSONL（含数据库导出或直接粘贴的日志文本）、OpenTelemetry `gen_ai.*` / Vercel AI SDK `ai.*`、Langfuse、PostHog `$ai_generation`、Helicone / Portkey。
- **单价表**：内置 Anthropic、OpenAI、Google Gemini、DeepSeek 公开 API 单价（含 5m/1h 缓存写入与 200k/272k 长上下文阶梯加价）；内部网关自定义模型名可在 `~/.config/trimto/prices.json` 覆盖，或直接沿用导出日志中的权威 `cost_usd`。
- **隐私安全**：100% 本地运行，零数据上传，绝不读取 `.env` 内容，内置 `--share` 脱敏。

## 开源协议

Apache-2.0 — 详见 [LICENSE](./LICENSE)。
