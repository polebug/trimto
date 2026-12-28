# Contributing to TrimTo

Thank you for contributing to **TrimTo**! TrimTo is a local-first LLM cost diagnosis and verification engine built on three non-negotiable engineering principles:

1. **Never fabricate savings.** If a rule cannot prove exact (`E`) or timeline-simulated (`S`) net savings, it emits an **Addressable Spend Pool (`A`)** only — zero arbitrary percentage multipliers (`spend * 0.4`, etc.).
2. **Never hide negative ROI.** Any optimization that busts prompt caches, adds auxiliary model overhead, or increases retries must account for its full net cost.
3. **UX safety always outranks dollar size.** Every rule belongs to a strict UX safety tier:
   - **`L0` — Zero UX Risk / Quality-Improving** (billing bugs, cache bugs, lossless serialization at `toModelOutput`, inner tool error storms, duplicate requests, Provider Batch / async tiers)
   - **`L1` — Low-Risk Architectural Tradeoff** (requires Replay / Bench verification: MCP Tool Search, `defer_loading`, Code Mode, progressive skill splitting, RAG tuning)
   - **`L2` — UX / Quality-Sensitive** (strictly ranked last, pool-only until paired `trimto bench` passes: model downgrades, reasoning/thinking cuts, verbosity cuts, history truncation, image/video downsampling)

---

## Three Ways to Contribute Rules

### 1. Propose a Rule (No Code Required)
Open a GitHub Issue using the **Rule Proposal** template (`.github/ISSUE_TEMPLATE/rule-proposal.yml`). Include:
- Target provider/SDK and exact mechanism
- Proposed UX tier (`L0`, `L1`, or `L2`)
- Counterfactual math or spend-pool definition
- At least one false-positive edge case where the rule must stay silent

### 2. Contribute a Built-In Rule PR (1 Rule = 1 File + 1 Paired Test)

Every built-in rule is a self-contained `TrimToRule` module under `src/rules/builtin/`. You do **not** need to edit `explain.ts`, `render-audit.ts`, or `detectors/index.ts`.

#### Step 1: Scaffold the rule & test
```bash
npm run new-rule -- \
  --id L0-25 \
  --slug json-to-toon \
  --ux L0 \
  --evidence E \
  --category D2_LOOPS_CONTEXT \
  --providers all
```

This creates:
- `src/rules/builtin/l0-25-json-to-toon.ts`
- `test/rules/l0-25-json-to-toon.test.ts`
- Auto-registers the rule in `src/rules/registry.ts`

See [`src/rules/builtin/l0-28-mcp-double-payload.ts`](src/rules/builtin/l0-28-mcp-double-payload.ts) and [`test/rules/l0-28-mcp-double-payload.test.ts`](test/rules/l0-28-mcp-double-payload.test.ts) as the golden reference.

#### Step 2: Implement `evaluate(ctx)` + Bilingual Copy
- Fill in `copy.en` and `copy.zh` directly inside your rule file.
- Document every `falsePositiveGuards` condition enforced in code.
- If `uxLevel === "L2"`, document concrete `qualityRisks` and emit `economicEvidence: "A"` with `estimatedSavings.microUsdRange: unavailable("addressable_spend_only")`.
- If `economicEvidence` is `"E"` or `"S"`, populate `costClaims` on emitted findings so TrimTo's marginal deduplicator prevents cross-rule double counting.

#### Step 3: Write Paired Tests & Run the Conformance Gate
Every rule PR **must** include at least:
1. **True Positive** test (minimal fixture/trace proving the rule fires with accurate evidence)
2. **False Positive Guard** test (compliant/safe fixture proving the rule stays silent)
3. *(If cache/TTL/window/routing)* a **counterexample / negative-ROI guard** proving the rule does not recommend a cost-increasing change.

Run the full check suite (including the automated `test/rule-contract.test.ts` conformance gate):
```bash
npm run typecheck && npm test
```

Inspect your rule in the active catalog:
```bash
node dist/src/cli/index.js rules
```

### 3. Author Local / Private Plugin Rules (Zero Core Edits)

Teams with internal gateways or organization-specific policies can drop custom rules directly into their repository without modifying TrimTo:

1. Create `<your-repo>/.trimto/rules/my-org-rule.mjs` exporting a `TrimToRule` object as `default` (or `export const rule = ...`).
2. Optionally disable specific built-in rules in `<your-repo>/trimto.config.mjs`:
   ```js
   export default {
     disableRules: ["L2-06"],
   };
   ```
3. Run `trimto rules .` or `trimto audit . --traces <file>` — TrimTo discovers and validates local plugin rules automatically.

Once a local rule proves valuable across repositories, submit it upstream using Option 2!

---

## Development Setup

- **Node.js**: `>= 22.18.0`
- **Install & test**:
  ```bash
  npm install
  npm run typecheck
  npm test
  ```
- **Offline tests only**: Unit and integration tests must never make live paid LLM API calls or require network access.
- **Zero private leaks**: Never commit proprietary company names, real customer data, or internal model aliases in fixtures or tests.
