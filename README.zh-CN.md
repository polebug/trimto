<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trimto-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/trimto.svg" />
    <img src="./docs/assets/trimto.svg" alt="TrimTo" width="248" />
  </picture>
</p>

<h3 align="center">剪掉冗余 Token，守住产品体验。</h3>

<p align="center">
  结合代码与真实日志找出 LLM 浪费，输出专业的审计报告，并用真实日志做回放验证，只做经得起检验的降本优化。
</p>

<p align="center">
  <a href="https://github.com/polebug/trimto/actions/workflows/ci.yml"><img src="https://github.com/polebug/trimto/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-84%20built--in-171613?style=flat-square" alt="84 条内置规则" />
</p>

<p align="center">
  <a href="#快速上手">快速上手</a> ·
  <a href="#为什么需要-trimto">为什么需要 TrimTo</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#规则与插件">规则与插件</a> ·
  <a href="#常用命令与-ci">命令与 CI</a> ·
  <a href="./README.md">English</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.png" alt="TrimTo 报告总览、质量门禁实测与终端输出" width="100%" />
</p>

<p align="center">
  <em>以上为 <code>trimto demo</code> 离线生成的样例报告（模拟 14 天、36,600 次调用、$9,552 账单）。</em>
</p>

> [!IMPORTANT]
> **真实业务落地数据（匿名 · 多 Agent SaaS，月均 LLM 费用 `$10k+`）**
> - **无体验改动（`L0`）**：不改 Prompt，直接定位多轮中途缓存失效和 5 分钟内缓存未命中问题。
> - **实测降本（`L2`）**：在核心业务场景上验证出 `$1,300–$2,300/月` 的真实省钱空间，同时保证回答与对话质量不下降。

---

## 为什么需要 TrimTo？

随着 AI Agent 越来越复杂，工具越接越多、上下文越滚越长，大模型费用很容易快速膨胀。想稳妥地把成本降下来，光靠人工零散排查或拍脑袋改代码远远不够。

TrimTo 把四项专业工程能力整合到一套本地流程里：

1. **专业的审计规则。** 内置 84 条面向 AI Agent 的实战规则，覆盖提示词缓存、MCP 与工具输出、多步循环、RAG 检索、多模态输入、重试风暴和模型选型，并按 `L0 → L1 → L2` 分级，优先处理不影响体验的纯浪费。
2. **清晰的审计报告。** 直接把线上花费对应到具体模块和代码位置，呈现优化前后花费区间、计算口径和落地建议，输出可直接用于团队评审和排期的 PDF 报告。
3. **真实日志回放验证。** 不靠拍脑袋估百分比，直接用团队真实的多日历史日志在本地离线模拟缓存命中和 TTL 效果（不调大模型，无额外费用），改代码前先算出真实省钱空间。
4. **严格的对话质量管控。** 凡是涉及调整 Prompt、压缩历史或切换模型的方案，都通过真实业务场景成对评测，确保回答准确率和对话质量不下降，再推进提 PR 上线。

---

## 快速上手

环境要求：**Node.js `>= 22.18`**，以及本机已登录的 **`claude`**、**`codex`** 或 **`agy`** CLI 之一。默认输出英文，加 `--lang zh` 切换中文。

```bash
npm i -g github:polebug/trimto
cd your-ai-repo
trimto --lang zh
```

> [!TIP]
> 想先离线看一份样例报告？运行 `trimto demo --lang zh -o trimto-demo.zh.pdf`。它使用内置模拟数据，不需要 Agent CLI，也不调用真实模型。

**运行 `trimto` 后的流程：**
1. 自动连接本机的 `claude`、`codex` 或 `agy`，挂好 8 个只读 MCP 工具，无需手动改配置。
2. 扫描代码里的模型调用点和日志表，并自动生成 `.trimto/.gitignore`，避免报告误提交到 Git。
3. 导出日志前会先征求一次同意。你可以授权导出数值日志、提供本地 CSV/JSONL 文件，或只做纯代码扫描。
4. 自动完成代码和日志分析、本地多日缓存回放与核心用例评测，最后在 `.trimto/reports/` 输出一份 PDF 报告。

**费用说明：** 代码诊断、缓存回放（`replay`）、CI 检查（`check`）和发版对账（`compare`）均在本地离线计算，不产生模型 API 费用。只有回答质量检测（`bench`）会调用真实模型，默认有 `$5` 的 `--budget` 预算上限。

---

## 工作原理

TrimTo 由本机 Coding Agent 与本地确定性引擎协同完成全流程，职责明确拆分：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow-light.svg" />
    <img src="./docs/assets/workflow-light.svg" alt="TrimTo 四阶段流程：诊断、验证、逐项提 PR、发版核账" width="100%" />
  </picture>
</p>

- **本机 Coding Agent**：读懂项目的日志结构，经授权后导出数值日志，编写最小代码改动和业务测试用例，并逐项提 PR。
- **TrimTo 本地引擎**：负责代码静态扫描、精确分桶计价、多日缓存回放、核心用例质量检测和上线后账单对比。

---

## 审计体系与质量保障

### 1. 风险分级（`L0 → L1 → L2`）

审计结果严格按用户体验风险从低到高排序，先处理无体验影响的浪费，再推进涉及架构或回答质量的调整：

| 分级 | 对用户的影响 | 典型问题 | 所需验证 |
|---|---|---|---|
| **`L0`** | 无影响（输出不变） | 中途缓存归零、5 分钟内缓存未命中、60 秒重复扣费、MCP 重复传参、无效重试 | 代码 + 日志或本地缓存回放 |
| **`L1`** | 可能影响架构或延迟 | Prompt 开头拼动态变量、工具列表每步变化、一次塞入 20+ 未用工具、循环内逐条调模型 | 本地缓存回放 + 冒烟测试 |
| **`L2`** | 可能影响回答质量 | 旗舰模型降档、调低思考预算、压缩对话历史、限制最大步数 | 缓存回放 + 回答质量检测 |

### 2. 成本核算口径（`E / S / A / B`）

报告中的所有金额均注明计算口径，不使用经验百分比估算：

- **`E`（精确计算）**：直接可算出的确定浪费，如 60 秒重复扣费、4xx 报错重试、离线任务改用半价 Batch API。
- **`S`（日志模拟）**：用历史时间戳免费重放缓存和 TTL 得出的结果。
- **`A`（待验支出池）**：未回放前只展示涉及的总花费，不提前猜能省多少。
- **`B`（实测校准）**：新旧方案成对评测后，按线上流量和缓存命中率校准的省钱区间。

核算省钱空间前，TrimTo 会先做一次 **账单体检（Ledger Health）**：去重重复上报的日志，排除包月订阅调用，将未收录模型单独归类，并标出缺少埋点的调用。

### 3. 回答质量检测（`trimto bench`）

涉及修改 Prompt、压缩历史或切换模型的方案，上线前都会经过成对质量评测，确保回答与对话质量不下降：

- **成对对照评测**：在相同真实业务场景下同时运行当前方案与候选方案，直接对比通过率、响应延迟与单次通过成本。
- **多维断言检查**：支持 JSON 格式与 Schema 校验、关键工具调用验证、输出长度检查以及自定义业务断言。
- **核心场景拦截**：将关键业务标为核心用例（`critical: true`）。只要任意核心用例不通过，无论候选方案便宜多少，报告都会直接标记拦截。
- **线上口径校准**：结合线上真实缓存命中率与流量占比，把样本评测结果换算为可落地的月度省钱区间。

---

## 规则与插件

运行 `trimto rules` 可查看全部生效规则。目前内置 **84 条规则**（`37 条 L0`、`24 条 L1`、`17 条 L2`、`6 条账单体检`），完整覆盖 `L0-01..41`、`L1-01..24`、`L2-01..17` 与 `D7.1–D7.2`：

| 规则范围 | 分级 | 口径 | 检测内容 |
|---|:---:|:---:|---|
| `L0-10` / `11` | `L0` | `S` | **Anthropic 缓存限制**：超过 4 个断点、5m 排在 1h 之前、20-block 回溯失效 |
| `L0-14` / `15` | `L0` | `S` | **缓存骤降与热窗未命中**：多轮中途缓存归零、同会话 5 分钟内连续未命中 |
| `L0-16` / `17` | `L0` | `S` | **缓存时间配错**：按真实请求间隔对比 `5m`、`1h` 和关闭缓存写入 |
| `L0-25`–`29` | `L0` | `A` | **无损负载瘦身**：TOON/TSV 表格压缩、MCP 双份传参、重复封装与超大工具输出 |
| `L0-32`–`37` | `L0` | `E` | **重试与报错风暴**：4xx 必败重试、多层重试叠加、工具连环报错与重复读未改文件 |
| `L1-01`–`15` | `L1` | `A` | **Agent 架构优化**：动态前缀、工具动态增删、MCP 按需搜索、PTC 与子代理隔离 |
| `L1-16`–`22` | `L1` | `A` | **RAG 与多模态管线**：分块重叠过高、`topK` 过度召回、缺 Reranker 与 Gemini Agentic Video |
| `L2-01`–`17` | `L2` | `A` | **质量门禁支出池**：旗舰模型分流、OpenAI/Claude/Gemini 思考预算、历史压缩与视觉/视频采样 |

### 自定义规则与贡献

- **团队私有规则**：把 `.mjs` 规则文件放到仓库的 `.trimto/rules/` 目录即可自动生效。可在 `trimto.config.mjs` 里用 `disableRules` 关掉单条内置规则。
- **贡献内置规则**：一条命令生成规则文件和测试模板，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

```bash
npm run new-rule -- --id L0-42 --slug my-cost-rule --tier L0 --basis E
```

---

## 常用命令与 CI

| 命令 | 说明 |
|---|---|
| `trimto [目录]` | 运行完整审计、缓存回放、质量评测并输出 PDF 报告 |
| `trimto fix [编号]` | 按 `trimto/fix-*` 独立分支逐项落地验证并提 PR，不直推 `main` |
| `trimto check . --base origin/main` | CI 成本检查（约 2 秒，不调大模型），新增高危浪费或模型单价翻倍时拦截 |
| `trimto compare` | 对比上线前后 1–7 天生产日志，剔除流量和结构变化后核验真实省钱效果 |
| `trimto rules` | 查看当前生效的内置规则与本地插件规则 |

### GitHub Actions 接入（约 2 秒，无 API 费用）

```yaml
# .github/workflows/trimto-check.yml
name: TrimTo Cost Guard
on: [pull_request]
jobs:
  cost-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx github:polebug/trimto check . --base origin/${{ github.base_ref }} --fail-on high --format markdown --lang zh
```

<details>
<summary><strong>更多参数与脚本直接调用</strong></summary>

```bash
# 语言、Agent 与 PR 选项
trimto --lang zh                                   # 中文输出（默认英文）
trimto --agent codex                               # 指定 claude | codex | agy
trimto fix 3.1 --draft --base main                 # 将单项优化提交为 Draft PR
trimto --dry-run                                   # 只打印最终命令与 MCP 配置，不启动进程

# 直接命令行运行（不启动 Agent，不产生模型调用费）
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs --lang zh -o final.zh.pdf
trimto audit . --static --lang zh -o static.zh.pdf
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z --lang zh -o post-deploy.zh.pdf
```

</details>

<details>
<summary><strong>在现有 IDE / Agent 对话中接入（可选）</strong></summary>

```bash
trimto setup   # 将 Skill 安装到用户目录（~/.claude / ~/.codex / ~/.agents）
```

</details>

<details>
<summary><strong>自定义模型价格</strong></summary>

内置 OpenAI、Anthropic、Google Gemini 和 DeepSeek 的公开单价。如需覆盖为企业协议价或自定义费率，可在 `~/.config/trimto/prices.json` 中配置。

</details>

---

## 支持的技术栈与隐私说明

- **代码框架**：TypeScript/JavaScript（Vercel AI SDK、OpenAI SDK、Anthropic SDK、Google GenAI）与 Python（`openai`、`anthropic`、`google-genai`、`litellm`、`langchain`、`langgraph`、`pydantic-ai`）。
- **日志格式**：CSV、JSONL、OpenTelemetry GenAI（`gen_ai.*`、`ai.*`）、Langfuse、PostHog（`$ai_generation`）、Helicone 与 Portkey。
- **隐私说明**：
  - 100% 本地运行，无云端后台，不上传任何遥测数据。
  - 不读取 `.env` 密钥，未经确认不查数据库。
  - 只使用 Token 数量和耗时等数值日志，不导出用户 Prompt 或模型回复正文。
  - 自动生成 `.trimto/.gitignore`，对外分享报告时支持 `--share` 脱敏。

## 参与贡献与开源协议

欢迎提规则建议、报 Bug 或直接提 PR，详见 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [规则提案模板](./.github/ISSUE_TEMPLATE/rule-proposal.yml)。

本项目基于 [Apache-2.0 协议](./LICENSE) 开源。
