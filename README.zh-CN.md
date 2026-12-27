# TrimTo

> **Agent 驱动的本地优先 LLM 降本诊断、实代码门禁与上线后账单验收工具（TypeScript/JS & Python）** —— 由 TrimTo 直接连接你本机已登录的 **Claude Code / Codex CLI / `agy` CLI**，在当前终端自动发起并驱动全闭环。

[English](./README.md)

TrimTo 不入侵生产网关、不绑定托管 SaaS、无需额外配置大模型 API Key，也不静默读取 `.env` 密钥或数据库：

1. **端到端自主审计与双门禁验证（`trimto`）**：在项目根目录敲 `trimto`，自动连接本机 `claude` / `codex` / `agy` 并挂载 8 个只读 MCP 工具；仅向你申请一次只读数值日志授权，获批后**由 Agent 全程自主主导跑完闭环**：适配表结构导出日志 → `D1`–`D7` 代码 × 账单初诊 → **自动跑门禁 1（`trimto replay`，\$0）多日时序缓存回放** → **自动跑门禁 2（`trimto bench`）质量硬否决** → 交付**唯一一份终版矢量 A4 PDF**。
2. **代码落地与实代码门禁（`trimto fix` / `trimto check`）**：落地优化改动并验证**刚刚改出来的真实代码**——2 秒 Git Diff AST 回归守卫（`trimto check`，可接 CI）+ 真实函数挂载 `prefixHash` 字节级热窗缓存回放 + 质量硬否决。
3. **上线后账单兑现（`trimto compare`）**：发版 24h–7d 后对比上线前后生产日志，剥离流量涨跌与模块结构漂移（Laspeyres `$/1k calls`），监控缓存命中率、均步数、错误率与 P95 延迟 → 1 页验收 PDF 与 PR/Slack 卡片（`省钱已兑现` / `省幅不及预期` / `生产反贵 · 建议回滚`）。

---

## 快速上手（2 条命令，零手配 MCP）

> 环境要求：**Node.js >= 22.18**，以及本机已安装并登录 **`claude`**、**`codex`** 或 **`agy`** CLI 之一。默认输出英文，传 `--lang zh` 可切中文。

```bash
# 1. 全局安装一次
npm i -g github:polebug/trimto

# 2. 进入任意 AI 工程目录，直接运行
cd your-ai-repo
trimto
```

**敲下 `trimto` 后自动发生的事：**
1. 自动扫描本机已安装的 `claude` / `codex` / `agy`（装了多个时仅首次询问一次并记住到 `~/.config/trimto/config.json`，随时可用 `--agent` 切换）。
2. 自动将 8 个只读 MCP 工具本地直连到当前 `trimto` 可执行文件（~40ms 秒启，零手动贴 JSON），并自动生成 `.trimto/.gitignore` 防止账单日志/PDF 被误提交进 git。
3. 秒级完成 AST 预扫，直接在当前终端启动交互会话：
   - **唯一需要你确认的节点**：列出调用点、日志源与查询入口，请求只读数值日志授权（`[1]` 同意导出 / `[2]` 提供文件或粘贴 log / `[3]` 纯静态扫描）。
   - **授权后全自动跑完**：Agent 自主完成清洗日志 → 代码×账单诊断 → **自动跑门禁 1 多日回放（\$0）** → **自动跑门禁 2 质量回放** → 产出终版 A4 PDF 到 `.trimto/reports/`（无需用户手动催跑回放）。

> **10 秒离线看报告效果（无需 Agent CLI 或任何 API Key）：**
> ```bash
> trimto demo --lang zh -o trimto-demo.zh.pdf
> ```

---

## 常用命令

### 交互式 Agent 命令（默认英文；加 `--lang zh` 切换中文）

| 命令 | 说明 |
|---|---|
| `trimto [path]` | 启动端到端自主审计会话（预扫 → 申请一次授权 → 联合诊断 → 自动跑双门禁回放 → 输出终版 PDF） |
| `trimto fix [目标]` | **逐项独立分支提 PR（绝不直推 `main`）**：默认按 ROI 顺序把全部已验证方案（或指定单项如 `trimto fix 3.1`）逐个切 `trimto/fix-*` 分支落地，对**真实改后代码**跑 `check_code_diff` + `prefixHash` `run_replay` + `run_bench`，通过后逐个 `gh pr create`（支持 `--draft`） |
| `trimto compare` | 上线后账单验收会话（获授权拉取发版前后日志 → `compare_traces` 输出 1 页验收 PDF） |
| `--base <branch>` | 指定 `trimto fix` 提 PR 的基线分支（默认自动检测 `main`/`master`）或 `trimto check` 对比 ref |
| `--draft` | `trimto fix` 以 Draft PR 形式提交（`gh pr create --draft`） |
| `--agent <claude\|codex\|agy>` | 指定本次使用的本机 Agent CLI |
| `--model <model>` | 透传模型参数给底层 Agent CLI |
| `--dry-run` | 打印解析后的启动命令、MCP 接线与开场上下文（不实际拉起进程） |

### 无头 / CI 确定性命令（\$0 LLM 费用，不拉起 Agent）

```bash
# GitHub Actions / PR 成本防回归守卫（~2s，高危回归或 >=2x 涨价模型直接退出码 1）
trimto check . --base origin/main --fail-on high --format markdown --lang zh

# 上线后生产账单对比（单文件按发版时间切分，或 --before/--after 双文件）
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z --lang zh -o post-deploy.zh.pdf

# 脚本单次无头调用
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs --lang zh -o final.zh.pdf
trimto audit . --static --lang zh -o static.zh.pdf
trimto replay . --traces traces.csv --lang zh
trimto bench . --traces traces.csv --lang zh
```

<details>
<summary>如果你已在 IDE 里的 Agent 对话中直接使用（可选）</summary>

```bash
trimto setup   # 默认写入用户全局目录（~/.claude / ~/.codex / ~/.agents，零污染业务仓库）并做环境自检
```
</details>

---

## 支持范围与隐私保障

- **代码库**：TypeScript/JavaScript（Vercel AI SDK、OpenAI、Anthropic、Google GenAI / Vertex）与 Python（`openai`、`anthropic`、`google-genai`、`litellm`、`langchain`/`langgraph`、`pydantic-ai`）。
- **运行日志**：CSV / JSONL（DB 导出或粘贴文本）、OTel `gen_ai.*` / `ai.*`、Langfuse、PostHog `$ai_generation`、Helicone / Portkey。
- **单价表**：内置主流公开单价（含 5m/1h 缓存写入与 200k/272k 阶梯断崖）；自定义/内部网关模型自动从 `cost_usd` 拟合费率，或在 `~/.config/trimto/prices.json` 覆盖。
- **隐私安全**：100% 本地运行，零数据上传，绝不读 `.env`，自动写入 `.trimto/.gitignore`，内置 `--share` 全脱敏模式。

## 开源协议

Apache-2.0 — 详见 [LICENSE](./LICENSE)。
