<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trimto-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/trimto.svg" />
    <img src="./docs/assets/trimto.svg" alt="TrimTo" width="248" />
  </picture>
</p>

<h3 align="center">剪掉冗余 Token，守住产品体验。</h3>

<p align="center">
  结合代码与真实日志定位 LLM 浪费，用回放逐项验真，只上线经得起验证的省钱方案。
</p>

<p align="center">
  <a href="https://github.com/polebug/trimto/actions/workflows/ci.yml"><img src="https://github.com/polebug/trimto/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-36%20built--in-171613?style=flat-square" alt="36 条内置规则" />
</p>

<p align="center">
  <a href="#快速上手">快速上手</a> ·
  <a href="#为什么需要-trimto">为什么需要 TrimTo</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#36-条内置规则与插件扩展">规则库</a> ·
  <a href="#常用命令与-ci-守卫">CLI 与 CI</a> ·
  <a href="./README.md">English</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.png" alt="TrimTo 矢量 A4 PDF 优化总览、门禁 2 质量硬否决实测与终端输出" width="100%" />
</p>

<p align="center">
  <em>通过 <code>trimto demo</code> 在本地 100% 离线生成的可复现生产级样例（14 天 · 36,600 次调用 · $9,552 账单 · 零 API Key）。</em>
</p>

> [!IMPORTANT]
> **真实生产环境验证（匿名商业多 Agent SaaS · 月 LLM 账单 `~$10k+` 规模）**
> - 在 **不改一句 Prompt、零体验损耗（`L0`）** 的前提下，自动抓出多轮中段 `<5m` 缓存归零与热窗前缀失效；
> - 双门禁 `trimto bench` 实测验证 **`$1,300–$2,300/月` 真实可落地降本**（6/6 核心业务用例全过），并**硬否决拦截**了一个表面省 `91%`、实则导致 6/6 核心用例退化的激进裁剪方案。

---

## 为什么需要 TrimTo？

做过生产级 AI 降本的团队，几乎都会踩中同样的三个坑：

- **可观测平台只画账单折线图，不会定位到具体代码行。** 仪表盘能告诉你这周花费涨了，但不会指出是哪段动态 System Prompt 打碎了缓存，或是哪个工具每次把 96 KB 冗余数据塞进上下文。
- **直接让大模型“帮我查哪里费 Token”极易虚报省钱数。** 通用 Agent 容易拍脑袋喊出“能省 40%–60%”，算错缓存 TTL 与阶梯单价，改完上线发现账单根本没降。
- **盲目削减上下文或降档模型，一上线就掉质量回滚。** 表面单次便宜 90% 的方案，往往在核心业务边界用例上悄无声息地失效。

TrimTo **不入侵生产网关，也不替代你现有的观测平台**——它读现有日志、驱动你本机的 Coding Agent，由确定性引擎充当裁判，把每一笔优化在合入前验真：

| 能力 | 观测平台 *(Langfuse, Helicone)* | AI 网关 *(LiteLLM, Portkey)* | 直接问 Coding Agent *(Claude / Codex)* | **TrimTo** |
|---|:---:|:---:|:---:|:---:|
| 零运行时代理 / 零额外延迟 | ✓ | — | ✓ | **✓** |
| 将账单异常精准映射到代码 AST 调用点 | — | — | 部分 | **✓** |
| 多日真实前缀缓存与 TTL 回放（`$0`） | — | — | — | **✓** |
| 提 PR 前核心用例质量硬否决门禁 | — | — | — | **✓** |
| 上线后剥离流量波动的真实账单核验 | — | — | — | **✓** |

---

## 快速上手

> **环境要求：** Node.js `>= 22.18`，以及本机已安装并登录 **`claude`**、**`codex`** 或 **`agy`** CLI 之一。默认输出英文，传 `--lang zh` 切换中文。

```bash
# 1. 全局安装一次
npm i -g github:polebug/trimto

# 2. 进入任意 TypeScript/JS 或 Python AI 工程目录，直接运行
cd your-ai-repo
trimto --lang zh
```

> [!TIP]
> **想先 10 秒零配置看完整 PDF 效果（无需 Agent CLI、无需 API Key）？**
> ```bash
> trimto demo --lang zh -o trimto-demo.zh.pdf
> ```

**敲下 `trimto` 后自动发生的事：**
1. **自动对接本机 Agent CLI**（`claude` / `codex` / `agy`），并在 ~40ms 内挂好 TrimTo 的 8 个只读 MCP 工具（零手动改 JSON）。
2. **AST 秒级预扫仓库**，定位 LLM 调用点、日志落盘表与查询入口，并自动写入 `.trimto/.gitignore` 防止本地日志和报告被误提交进 git。
3. **仅向你申请一次只读数值日志授权**（`[1]` 导出数值日志 / `[2]` 提供本地 CSV 或 JSONL / `[3]` 纯静态代码扫描）。绝不静默读 `.env` 或用户对话正文。
4. **获批后全程自主跑完闭环**：代码 × 账单联合诊断 → 门禁 1 多日缓存回放（`$0`） → 门禁 2 核心用例质量实测 → 交付**唯一一份终版矢量 A4 PDF** 到 `.trimto/reports/`。

---

## 工作原理

TrimTo 把 **“需要动态判断的事”** 和 **“大模型最容易算错的账”** 彻底分离：你本机的 Coding Agent 是**选手（Player）**，TrimTo 确定性引擎是**只读裁判（Referee）**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow-light.svg" />
    <img src="./docs/assets/workflow-light.svg" alt="TrimTo 四阶段闭环：诊断、双门禁验真、逐项提 PR、上线后核账" width="100%" />
  </picture>
</p>

- **选手（本机 Coding Agent）** 负责动态工程操作：读懂任意仓库的数据库/日志表结构、经你授权导出纯数值日志、落地最小代码改动、编写贴合业务的回放用例并逐项提 PR。
- **只读裁判（TrimTo 8 个确定性 MCP 工具）** 负责所有硬核算术与门禁：AST 静态分析、分桶单价核算、`±15%` 基线自校准的多日缓存时序回放、核心用例质量硬否决，以及 Laspeyres 同结构加权后的上线账单验收。

---

## 为什么数字可信、不虚报？

### 1. 体验优先分级（`L0 → L1 → L2`）

严格按用户体验风险从低到高排序，先清掉 0 体验损耗的纯浪费，再碰敏感改动：

| 等级 | 用户体验影响 | 典型问题 | 所需门禁 |
|---|---|---|---|
| **`L0`** | **零体验风险** — 模型输入输出语义完全不变 | 多轮中段缓存归零、`<5m` 热窗失效、60s 重复计费、MCP 双份 Payload、终止错误重试风暴 | 代码 + 日志 / `$0` 时序回放 |
| **`L1`** | **架构 / 延迟待验** | System Prompt 头部混入时间戳/租户 ID、`prepareStep` 改写工具集、20+ 工具全量绑定、循环内逐条调 LLM | `$0` 回放 + 冒烟检查 |
| **`L2`** | **质量 / 体验敏感** | 旗舰模型降档、削减推理思考预算、冷历史压缩、限制最大步数 | **强制双门禁**（`replay` + `bench` 硬否决） |

### 2. 零“拍脑袋百分比”（`E / S / A / B`）

TrimTo 绝不对任何账单乘以臆测的“假设省 50%”。每一个金额都标注严格出处：

- **`E`（精确反事实下限）** — 数学上可证明的确定浪费（如 60s 重复计费、4xx 终止错误重试、离线任务切换 `-50%` Batch API）。
- **`S`（多日时序模拟）** — 基于真实历史时间戳跑完的 `$0` 缓存与 TTL 重放。
- **`A`（可优化支出池）** — 未过双门禁前只诚实展示涉及的总花费池，绝不虚构节省百分比。
- **`B`（实测校准）** — 经过真实样本基线 vs 候选方案成对评测、并按线上热缓存与流量切片校准后的可兑现省钱额。

### 3. 账单健康体检优先（Ledger Health）

在计算任何一分钱省钱之前，先核查账单底座：按 `providerRequestId` 去除重复埋点、隔离订阅制固定配额（`$0` 边际现金）、将未收录自定义模型诚实归入 `unallocated` 桶，并标出缺少归因埋点的“暗支出”。

---

## 36 条内置规则与插件扩展

运行 `trimto rules` 可随时查看本机生效的全部规则。以下是 36 条内置规则（`17 L0 · 7 L1 · 7 L2 · 5 账单体检`）中的代表项：

| 规则 ID | 安全等级 | 口径 | 捕获的真实问题 |
|---|:---:|:---:|---|
| `L0-14` | `L0` | `S` | **多轮中段缓存归零**：同一轮 Agent 在 `<5m` 内热缓存骤降为 0 |
| `L0-15` | `L0` | `S` | **同会话 `<5m` 热窗失效**：同 Session 短间隔连续请求未命中前缀缓存 |
| `L0-16` / `17` | `L0` | `S` | **缓存 TTL 错配**：基于真实请求间隔对比 `5m` / `1h` / 关闭缓存写入 |
| `L0-28` | `L0` | `A` | **MCP 双份 Payload**：同时把 `content` 与 `structuredContent` 重复塞入上下文 |
| `L0-29` | `L0` | `A` | **超大工具输出**：大体积工具返回在后续多步被反复重读（适合无损 `toModelOutput` 投影） |
| `L0-32` / `33` | `L0` | `E` | **终止错误重试风暴**：不可恢复 4xx 重试、手写重试叠加 SDK 重试与工具内报错空转 |
| `L1-01` | `L1` | `A` | **提示词头部动态变量**：时间戳、UUID、租户 ID 写在顶部导致前缀缓存失效 |
| `L2-01` | `L2` | `A` | **旗舰模型支出池**：定位适合通过 `trimto bench` 成对评测分流的调用点 |

### 编写团队私有规则，或向社区贡献内置规则

- **团队私有插件**：在业务仓库放入 `.trimto/rules/*.mjs`，`audit` / `check` / `rules` 会自动加载生效（可通过 `trimto.config.mjs` 的 `disableRules` 禁用单条规则）。
- **向 TrimTo 贡献内置规则**：一条命令生成规则骨架、测试模板并自动注册，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)：

```bash
npm run new-rule -- --id L0-42 --slug my-cost-rule --tier L0 --basis E
```

---

## 常用命令与 CI 守卫

| 命令 | 说明 |
|---|---|
| `trimto [path]` | 端到端自主审计 → `$0` 多日缓存回放 → 质量硬否决实测 → 输出统一矢量 A4 PDF |
| `trimto fix [目标]` | **逐项独立分支提 PR（绝不直推 `main`）**：切 `trimto/fix-*` 分支、对**真实改后代码**跑 `check_code_diff` + `prefixHash` 回放 + 质量实测，通过后逐个提 PR |
| `trimto check . --base origin/main` | **~2 秒 CI 成本防回归守卫**（`$0` LLM 费用）：新增高危成本回归或模型单价翻倍时返回退出码 `1` |
| `trimto compare` | **上线后真实账单验收**（对比发版前后 24h–7d 日志）：Laspeyres 同结构 `$/1k calls` → `省钱已兑现` / `省幅不及预期` / `生产反贵 · 建议回滚` |
| `trimto rules` | 查看全部生效的内置规则与本地自定义插件规则 |

### GitHub Actions PR 成本防回归守卫（~2s，`$0` 费用）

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
<summary><strong>无头模式命令与进阶参数</strong></summary>

```bash
# 语言、Agent 与 PR 选项
trimto --lang zh                                   # 中文报告与交互（默认英文）
trimto --agent codex                               # 指定本机 Agent CLI：claude | codex | agy
trimto fix 3.1 --draft --base main                 # 将单项优化以 Draft PR 方式提交
trimto --dry-run                                   # 查看解析后的启动命令与 MCP 接线（不拉起进程）

# 确定性无头命令（$0 LLM 费用，不拉起 Agent）
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs --lang zh -o final.zh.pdf
trimto audit . --static --lang zh -o static.zh.pdf
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z --lang zh -o post-deploy.zh.pdf
```

</details>

<details>
<summary><strong>在已有 IDE Agent 对话中使用（Claude Code / Codex / agy / Cursor）</strong></summary>

```bash
trimto setup   # 默认写入用户全局目录（~/.claude / ~/.codex / ~/.agents，零污染业务仓库）
```

</details>

<details>
<summary><strong>自定义模型单价覆盖</strong></summary>

内置主流模型 2026 公开单价（含 OpenAI GPT-5/4o 及 Responses 2h/8h 后台折扣、Anthropic Claude 4.6/4.5 独立缓存读与 5m/1h 写入、Google Gemini、DeepSeek）。企业协议价或内部网关模型可在 `~/.config/trimto/prices.json` 本地覆盖。

</details>

---

## 支持范围与隐私保障

- **代码库**：TypeScript / JavaScript（Vercel AI SDK、OpenAI SDK、Anthropic SDK、Google GenAI / Vertex）与 Python（`openai`、`anthropic`、`google-genai`、`litellm`、`langchain` / `langgraph`、`pydantic-ai`）。
- **运行日志**：CSV / JSONL（Postgres / ClickHouse 导出或粘贴文本）、OpenTelemetry GenAI（`gen_ai.*` / `ai.*`）、Langfuse、PostHog（`$ai_generation`）、Helicone、Portkey。
- **隐私红线**：
  - **100% 本地运行** — 无托管后端、零遥测数据上传。
  - **绝不读取 `.env` 密钥**，未经明确授权绝不静默查询数据库。
  - **仅需数值用量日志** — 成本归因与时序回放不依赖任何用户 Prompt 或回答正文。
  - **默认防泄密** — 自动写入 `.trimto/.gitignore`，并内置 `--share` 全脱敏模式方便对外分享案例。

## 参与贡献与开源协议

欢迎提交新规则提案、Bug 反馈或 PR — 请查阅 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [规则提案模板](./.github/ISSUE_TEMPLATE/rule-proposal.yml)。

本项目采用 [Apache-2.0 协议](./LICENSE) 开源。
