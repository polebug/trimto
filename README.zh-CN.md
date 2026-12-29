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
  <a href="https://www.npmjs.com/package/trimto"><img src="https://img.shields.io/npm/v/trimto?style=flat-square&color=171613" alt="npm version" /></a>
  <a href="https://github.com/polebug/trimto/actions/workflows/ci.yml"><img src="https://github.com/polebug/trimto/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-84%20built--in-171613?style=flat-square" alt="84 条内置规则" />
</p>

<p align="center">
  <a href="https://trimto.polebug.com">官网</a> ·
  <a href="#trimto-能帮你做什么">功能概览</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#怎么保证省钱真实不掉体验">质量保障</a> ·
  <a href="#覆盖哪些常见浪费">规则清单</a> ·
  <a href="#常用命令与-ci">常用命令</a> ·
  <a href="./README.md">English</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.png" alt="TrimTo 报告总览、质量门禁实测与终端输出" width="100%" />
</p>

<p align="center">
  <em>运行 <code>trimto demo</code> 即可在本地离线生成这份样例报告（模拟 14 天、36,600 次调用、$9,552 账单）。</em>
</p>

> [!IMPORTANT]
> **真实业务落地案例（匿名多 Agent SaaS，月均 LLM 费用 `$10k+`）**
> - 不改 Prompt，直接定位多轮对话中途缓存失效和短间隔缓存未命中。
> - 在核心业务场景上验证出 `$1,300–$2,300/月` 的真实省钱空间，同时保证对话与回答质量不下降。

---

## TrimTo 能帮你做什么

AI Agent 工具越接越多、上下文越来越长，大模型账单往往涨得很快。TrimTo 把降本做成一套清晰、可验证的本地流程：

- **84 条专业审计规则**：覆盖提示词缓存、MCP 与工具返回、多步循环、RAG 检索、多模态和模型选型，优先处理不影响体验的浪费。
- **可落地的审计报告**：把线上花费拆解到具体模块和代码位置，给出优化前后花费区间和修复建议，直接输出 PDF 报告。
- **真实日志回放验证**：用团队多日历史日志在本地离线模拟缓存和 TTL 效果，不调大模型，也不凭经验瞎估。
- **对话质量把关**：涉及改 Prompt、压缩历史或换模型的方案，都会用真实业务场景成对评测，确认回答质量不下降再上线。

---

## 快速上手

需要 **Node.js 22.18+**，以及本机已登录的 **Claude Code**、**Codex CLI** 或 **agy** 之一。默认输出英文，加 `--lang zh` 切换中文。

```bash
npm i -g trimto
cd your-ai-repo
trimto --lang zh
```

> [!TIP]
> 不安装也想先离线看一份完整样例报告？运行 `npx trimto demo --lang zh -o trimto-demo.zh.pdf`。它使用内置模拟数据，不需要 Agent CLI，也不调用真实模型。

**运行 `trimto` 后的四步流程：**
1. 自动连接本机已装的 Agent CLI 并挂好只读工具，不用手动改配置。
2. 扫描代码里的模型调用点和日志表，并自动生成 `.trimto/.gitignore`，避免本地报告提交进 Git。
3. 导出日志前会先征求一次同意。你可以授权导出数值日志、提供本地 CSV 或 JSONL 文件，或只做纯代码扫描。
4. 自动完成代码和日志分析、本地缓存回放与质量评测，最后在 `.trimto/reports/` 输出一份 PDF 报告。

**关于费用：** 代码诊断、缓存回放、CI 检查和发版对账都在本地离线完成，不产生模型 API 费用。只有回答质量检测（`trimto bench`）会调用真实模型，受 `trimto.yaml` 中的 `budgetUsd` 限制（默认 `$2`，也可用 `--budget` 覆盖）。

---

## 工作原理

TrimTo 由本机 Coding Agent 与本地确定性引擎协同完成全流程：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow-light.svg" />
    <img src="./docs/assets/workflow-light.svg" alt="TrimTo 四阶段流程：诊断、验证、逐项提 PR、发版核账" width="100%" />
  </picture>
</p>

- **本机 Coding Agent**：读懂项目的日志表结构，经授权后导出数值日志，编写最小代码改动和业务测试用例，并逐项提 PR。
- **TrimTo 本地引擎**：负责代码静态扫描、精确分桶计价、多日缓存回放、回答质量检测和上线后账单对比。

---

## 怎么保证省钱真实、不掉体验？

### 1. 先修纯浪费，再动影响体验的地方

报告自动按对用户的影响从低到高排序：

- **最优先**：不影响模型输出的纯浪费，如缓存失效、重复扣费、无效重试。
- **其次**：可能影响架构或延迟的调整，需配合缓存回放验证。
- **最后**：可能影响回答质量的改动（换模型、压缩历史等），必须先通过质量评测。

### 2. 拒绝拍脑袋估省钱

- 分析前先做账单体检，自动去重重复日志，剔除包月订阅调用。
- 未验证的模块只如实列出当前花费，不随便写“预计省 50%”。
- 只有算术可证、日志回放或实测验证过的项目，才给出具体省钱区间。

### 3. 回答质量不通过直接拦截

- 涉及改 Prompt、删历史或降档模型时，`trimto bench` 用真实业务对话同时跑新旧方案。
- 自动检查输出格式、关键工具调用与自定义业务断言。
- 核心业务可标为必过项，只要任意一项退化，无论多便宜都会直接拦截。

<details>
<summary>查看报告中的分级与核算代号说明</summary>

- **风险分级**：`L0` 无体验影响，`L1` 可能影响架构或延迟，`L2` 可能影响回答质量（需先过质量评测）。
- **核算口径**：`E` 算术精确可证，`S` 多日历史日志模拟，`A` 未验支出池，`B` 实测并按线上流量校准。

</details>

---

## 覆盖哪些常见浪费？

TrimTo 内置 **84 条规则**，运行 `trimto rules` 可查看完整列表。主要覆盖六大类：

| 类别 | 典型排查内容 |
|---|---|
| 提示词缓存 | 断点配置错误、多轮中途缓存归零、短间隔重复未命中、缓存有效期配错、工具顺序漂移 |
| 工具与 MCP 负载 | 超大工具结果反复重读、MCP 重复传参、冗长 JSON 表格、重复包装与二次序列化 |
| 重试与无效循环 | 必败报错反复重试、多层重试叠加、工具连环报错空转、重复读取未修改的文件 |
| Agent 架构 | Prompt 开头混入动态变量、一次塞入过多未用工具、多步查询未聚合、长探索污染主会话 |
| RAG 与多模态 | 分块重叠过高、一次召回过多片段、缺少精排、重复计算向量、高分辨率图片与视频帧率 |
| 模型与推理开销 | 旗舰模型分流、思考预算过高、超长对话历史压缩、过高输出上限与联网搜索开销 |

也支持把团队私有规则放到 `.trimto/rules/*.mjs` 自动生效，或用 `npm run new-rule` 向社区贡献新规则，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 常用命令与 CI

| 命令 | 用途 |
|---|---|
| `trimto` | 运行完整审计、本地缓存回放、质量评测并输出 PDF 报告 |
| `trimto fix` | 按独立分支逐项落地验证并提 PR，不直推主分支 |
| `trimto check --base origin/main` | CI 成本检查（约 2 秒，不调大模型），新增高危浪费或费用暴涨时拦截 |
| `trimto compare` | 对比上线前后 1–7 天真实日志，剔除流量变化后核验省钱效果 |
| `trimto rules` | 查看当前生效的全部内置规则与自定义规则 |

### GitHub Actions 接入（约 2 秒，无 API 费用）

```yaml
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
      - run: npx trimto check . --base origin/${{ github.base_ref }} --fail-on high --format markdown --lang zh
```

<details>
<summary>更多参数、脚本直接运行与 IDE 接入</summary>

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

# 在现有 IDE Agent 对话中安装 Skill（可选，仅写入用户目录）
trimto setup
```

内置 OpenAI、Anthropic、Google Gemini 与 DeepSeek 的公开单价，如需覆盖为企业协议价可在 `~/.config/trimto/prices.json` 中配置。

</details>

---

## 支持范围与隐私

- **代码栈**：TypeScript、JavaScript（Vercel AI SDK、OpenAI SDK、Anthropic SDK、Google GenAI）与 Python（openai、anthropic、google-genai、litellm、langchain、langgraph、pydantic-ai）。
- **日志格式**：CSV、JSONL、OpenTelemetry、Langfuse、PostHog、Helicone、Portkey。
- **隐私保障**：100% 本地运行，无云端后台与遥测上传；不读取 `.env`，未经确认不查数据库；仅使用数值用量日志，不导出用户对话正文；自动生成 `.trimto/.gitignore` 并支持 `--share` 一键脱敏。

## 参与贡献与协议

欢迎提规则建议、报 Bug 或直接提 PR，详见 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [规则提案模板](./.github/ISSUE_TEMPLATE/rule-proposal.yml)。

本项目基于 [Apache-2.0 协议](./LICENSE) 开源。
