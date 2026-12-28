<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trimto-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/trimto.svg" />
    <img src="./docs/assets/trimto.svg" alt="TrimTo" width="248" />
  </picture>
</p>

<h3 align="center">剪掉冗余 Token，守住产品体验。</h3>

<p align="center">
  结合代码与真实日志找出 LLM 浪费，上线前用回放逐项验证，只做真能省钱、不掉质量的优化。
</p>

<p align="center">
  <a href="https://github.com/polebug/trimto/actions/workflows/ci.yml"><img src="https://github.com/polebug/trimto/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-36%20built--in-171613?style=flat-square" alt="36 条内置规则" />
</p>

<p align="center">
  <a href="#快速上手">快速上手</a> ·
  <a href="#为什么需要-trimto">为什么用 TrimTo</a> ·
  <a href="#它是怎么工作的">工作原理</a> ·
  <a href="#36-条内置规则与自定义插件">规则库</a> ·
  <a href="#常用命令与-ci-集成">CLI 与 CI</a> ·
  <a href="./README.md">English</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.png" alt="TrimTo 报告总览、质量门禁实测与终端输出" width="100%" />
</p>

<p align="center">
  <em>运行 <code>trimto demo</code> 即可用内置模拟数据离线生成这份样例报告（模拟 14 天、36,600 次调用、$9,552 账单）。</em>
</p>

> [!IMPORTANT]
> **真实业务落地案例（匿名 · 商业化多 Agent SaaS，月均 LLM 费用 `$10k+`）**
> - **零体验改动（`L0`）**：不动一句 Prompt，直接查出多轮对话中途缓存失效、5 分钟内连续请求未命中缓存等问题；
> - **先测再上（`L2`）**：用真实会话回放验证出 **`$1,300–$2,300/月`** 的真实省钱空间（6 个核心场景全通过）；同时拦下了一个“表面省 `91%`、实际把 6 个核心场景全跑崩”的激进截断方案。

---

## 为什么需要 TrimTo？

做过生产级 AI 降本的团队，几乎都会遇到这三个问题：

- **监控看板只告诉你钱花多了，不告诉你该改哪行代码。** 你能看到这周账单涨了，但不知道是哪段 Prompt 破坏了缓存，还是哪个工具每次往上下文里塞了 96 KB 冗余数据。
- **直接让 AI 帮你排查，很容易“画大饼”。** 随便问大模型“怎么省 Token”，它往往拍脑袋说“能省 40%–60%”，既算不准缓存有效期，也算不清阶梯定价，改完上线发现账单根本没少。
- **盲目删历史、换便宜模型，上线掉质量只能回滚。** 单看一次调用便宜 90%，结果核心业务一跑就出错，最后白折腾一圈又撤回。

TrimTo **不加代理、不换网关，也不替代你现有的监控平台**——直接读你的日志，配合本机 Coding Agent 查代码、跑回放，在改代码上线前，就把“真能省多少钱、会不会掉效果”算清楚：

| 能力 | 监控平台 *(Langfuse, Helicone)* | AI 网关 *(LiteLLM, Portkey)* | 直接问 Coding Agent *(Claude / Codex)* | **TrimTo** |
|---|:---:|:---:|:---:|:---:|
| 不接代理，零线上延迟 | ✓ | — | ✓ | **✓** |
| 账单异常直接定位到具体代码行 | — | — | 部分 | **✓** |
| 多日历史日志缓存回放（免费） | — | — | — | **✓** |
| 提 PR 前自动跑核心用例防掉质量 | — | — | — | **✓** |
| 上线后剔除流量波动，核验真实省钱效果 | — | — | — | **✓** |

---

## 快速上手

> **前置条件：** Node.js `>= 22.18`，且本机已安装并登录 **`claude`**、**`codex`** 或 **`agy`** CLI 之一。默认英文输出，加 `--lang zh` 切换中文。

```bash
# 1. 全局安装一次
npm i -g github:polebug/trimto

# 2. 进入任意 TypeScript/JS 或 Python 的 AI 仓库直接运行
cd your-ai-repo
trimto --lang zh
```

> [!TIP]
> **不想配环境，只想先看一份离线样例报告？**（用内置模拟数据生成，不调真实模型，也无需 Agent CLI）
> ```bash
> trimto demo --lang zh -o trimto-demo.zh.pdf
> ```

**运行 `trimto` 后会自动完成四步：**
1. **自动连上本机 Agent**：检测本机已装的 `claude` / `codex` / `agy`，自动挂载 TrimTo 的 8 个只读工具，不用手动改任何 JSON 配置。
2. **先扫代码结构**：几秒内找出项目里所有调大模型的位置和日志表，同时自动写入 `.trimto/.gitignore`，避免本地日志和报告误提交进 Git。
3. **只问一次日志授权**：列出能查到的日志来源，等你同意后再导出纯数值用量（你也可以直接传本地 CSV/JSONL，或者只做纯代码扫描）。全程不读 `.env`，也不看用户对话正文。
4. **自动跑完分析与验证**：代码 × 日志诊断（`$0`）→ **多日缓存回放**（`replay`，本地模拟、`$0`、不需要模型 API Key）→ **质量实测**（`bench`，需调用真实模型或你项目的本地调用入口来验效果，内置 `--budget` 预算上限，默认 `$5`，跑一轮通常不到 `$1`）→ 在 `.trimto/reports/` 输出完整 PDF 报告。

---

## 它是怎么工作的？

大模型很擅长读代码、写代码，但特别容易算错 Token 账单和缓存命中率。所以 TrimTo 把两件事彻底拆开：**你的 Coding Agent 负责干活，TrimTo 引擎负责算账和把关。**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow-light.svg" />
    <img src="./docs/assets/workflow-light.svg" alt="TrimTo 四阶段闭环：诊断、双门禁验真、逐项提 PR、上线后核账" width="100%" />
  </picture>
</p>

- **本机 Coding Agent（干活）**：读懂你项目里千奇百怪的日志表结构、经你同意后导出纯数值日志、按最小改动修改代码、补充贴合业务的测试用例，并逐项提 PR。
- **TrimTo 本地引擎（算账 + 把关）**：通过 8 个只读工具做代码静态扫描、精确分桶计价、多日历史日志缓存模拟、核心用例质量拦截，以及上线后剔除流量涨跌的真实账单复核。

---

## 为什么敢信这份报告的数字？

### 1. 先修纯浪费，再动影响体验的地方（`L0 → L1 → L2`）

报告严格按“对用户体验的风险”从低到高排序，绝不为了省 Token 把产品改坏：

| 分级 | 对用户的影响 | 典型问题 | 上线前验证方式 |
|---|---|---|---|
| **`L0`** | **无体验影响**（模型输入输出语义不变） | 多轮中途缓存归零、5 分钟内热缓存未命中、60 秒重复扣费、MCP 重复传数据、无效重试风暴 | 代码 + 日志 / 免费缓存模拟 |
| **`L1`** | **需确认架构或延迟** | Prompt 开头拼时间戳/租户 ID、工具定义每步变化、一次塞入 20+ 未用工具、循环里逐条调模型 | 免费模拟 + 冒烟检查 |
| **`L2`** | **可能影响回答质量** | 旗舰模型换轻量模型、调低思考预算、压缩历史上下文、限制最大步数 | **强制双门禁**（缓存回放 + 质量评测） |

### 2. 拒绝拍脑袋估百分比（`E / S / A / B` 口径标注）

TrimTo 从不随便写“预计省 50%”，报告里的每个金额都标明是怎么算出来的：

- **`E`（确定可省）**：算术上就能直接证出来的纯浪费（比如 60 秒内重复扣费、4xx 报错反复重试、离线任务改走半价 Batch API）。
- **`S`（日志模拟）**：拿真实历史时间戳免费重放缓存与 TTL 算出来的省钱额。
- **`A`（待验支出池）**：还没跑回放前，只老实告诉你这块一共花了多少钱，绝不瞎猜能省多少。
- **`B`（实测校准）**：拿真实业务用例跑完新旧方案对比，再按线上流量和缓存命中率校准后的实际省钱区间。

### 3. 算省钱前，先给账单“排雷”（Ledger Health）

在统计任何优化空间之前，TrimTo 会先清理账单里的脏数据：按请求 ID 去重重复上报的日志、剔除包月/订阅制这种省了也不少花钱的调用、把价格表里没收录的自定义模型单独归类不乱套费率，并标出没加埋点统计的“黑盒花费”。

---

## 36 条内置规则与自定义插件

随时运行 `trimto rules` 查看本机生效的全部规则。以下是 36 条内置规则（`17 条 L0 · 7 条 L1 · 7 条 L2 · 5 条账单体检`）里的代表项：

| 规则 ID | 分级 | 口径 | 解决什么问题 |
|---|:---:|:---:|---|
| `L0-14` | `L0` | `S` | **多轮中途缓存归零**：同一个 Agent 任务跑了一半，5 分钟内缓存命中突然掉成 0 |
| `L0-15` | `L0` | `S` | **短间隔缓存未命中**：同一个会话不到 5 分钟连续发请求，却没复用上一次缓存 |
| `L0-16` / `17` | `L0` | `S` | **缓存有效期配错**：按真实请求间隔算清该用 `5m`、`1h` 还是直接关掉缓存写入 |
| `L0-28` | `L0` | `A` | **MCP 重复传参**：把 `content` 和 `structuredContent` 两份一样的数据同时塞给模型 |
| `L0-29` | `L0` | `A` | **工具返回太臃肿**：超大工具结果在后续多轮里被反复重读（适合无损精简字段） |
| `L0-32` / `33` | `L0` | `E` | **无效重试与报错空转**：4xx 必败报错反复重试、手写重试叠加 SDK 重试、工具连环报错白烧步数 |
| `L1-01` | `L1` | `A` | **Prompt 开头拼动态变量**：把时间戳、UUID、租户 ID 写在最前面，导致每次缓存都失效 |
| `L2-01` | `L2` | `A` | **旗舰模型大头支出**：找出全量跑贵模型的入口，交给 `trimto bench` 评测能否安全降档 |

### 写团队私有规则，或给社区贡献新规则

- **团队私有规则**：直接在业务仓库建 `.trimto/rules/*.mjs`，每次跑 `audit` / `check` / `rules` 会自动生效（也可以在 `trimto.config.mjs` 里用 `disableRules` 关掉某条内置规则）。
- **向 TrimTo 贡献内置规则**：一条命令自动生成规则骨架、测试文件并完成注册，具体见 [CONTRIBUTING.md](./CONTRIBUTING.md)：

```bash
npm run new-rule -- --id L0-42 --slug my-cost-rule --tier L0 --basis E
```

---

## 常用命令与 CI 集成

| 命令 | 用途 |
|---|---|
| `trimto [目录]` | 完整审计：代码 × 日志排查 → 免费缓存回放 → 核心用例质量评测 → 生成最终 PDF 报告 |
| `trimto fix [编号]` | **逐项开独立分支提 PR（绝不直推 `main`）**：自动切 `trimto/fix-*` 分支，对改完后的真实代码复跑检查与回放，通过后再提 PR |
| `trimto check . --base origin/main` | **CI 成本拦截（约 2 秒，不调大模型）**：PR 新增高危浪费写法或模型单价暴涨（`>= 2×`）时直接拦截报错 |
| `trimto compare` | **上线后账单核验**：对比发版前后 1–7 天日志，剔除流量涨跌与业务占比变化，判断是 `省钱已兑现`、`不及预期` 还是 `反而变贵 · 建议回滚` |
| `trimto rules` | 查看当前生效的全部内置规则与本地自定义规则 |

### GitHub Actions 接入 PR 成本拦截（约 2 秒，免费）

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
<summary><strong>更多命令行参数 &amp; 脚本直接调用（不启动 Agent）</strong></summary>

```bash
# 语言、Agent 选择与 PR 参数
trimto --lang zh                                   # 中文报告与交互（默认英文）
trimto --agent codex                               # 指定使用 claude | codex | agy
trimto fix 3.1 --draft --base main                 # 将单项优化提交为 Draft PR
trimto --dry-run                                   # 只打印最终命令与 MCP 配置，不真正启动

# 纯脚本直接运行（不启动 Agent，零大模型费用）
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs --lang zh -o final.zh.pdf
trimto audit . --static --lang zh -o static.zh.pdf
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z --lang zh -o post-deploy.zh.pdf
```

</details>

<details>
<summary><strong>在现有 IDE / Agent 对话中接入（可选）</strong></summary>

```bash
trimto setup   # 将 Skill 安装到用户目录（~/.claude / ~/.codex / ~/.agents），不污染业务仓库
```

</details>

<details>
<summary><strong>自定义模型价格</strong></summary>

内置主流模型 2026 公开单价（含 OpenAI GPT-5/4o 及 Responses 2h/8h 后台折扣、Anthropic Claude 4.6/4.5 缓存读与 5m/1h 写入、Google Gemini、DeepSeek）。企业协议价或自建网关模型可在 `~/.config/trimto/prices.json` 本地覆盖。

</details>

---

## 支持的技术栈与隐私说明

- **代码框架**：TypeScript / JavaScript（Vercel AI SDK、OpenAI SDK、Anthropic SDK、Google GenAI / Vertex）与 Python（`openai`、`anthropic`、`google-genai`、`litellm`、`langchain` / `langgraph`、`pydantic-ai`）。
- **日志格式**：CSV / JSONL（数据库导出或直接粘贴日志文本）、OpenTelemetry GenAI（`gen_ai.*` / `ai.*`）、Langfuse、PostHog（`$ai_generation`）、Helicone、Portkey。
- **隐私承诺**：
  - **完全本地运行**：没有云端后台，不上传任何遥测数据。
  - **不碰密钥和生产库**：绝不读 `.env`，未经你确认绝不查数据库。
  - **只看数字不看聊天内容**：算账和回放只用 Token 数量和耗时，不导出用户 Prompt 或模型回复正文。
  - **防误提交 & 一键脱敏**：自动写好 `.trimto/.gitignore`，对外分享报告时加 `--share` 即可隐藏项目名与模块名。

## 参与贡献与开源协议

欢迎提新规则建议、报 Bug 或直接提 PR —— 见 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [规则提案模板](./.github/ISSUE_TEMPLATE/rule-proposal.yml)。

本项目基于 [Apache-2.0 协议](./LICENSE) 开源。
