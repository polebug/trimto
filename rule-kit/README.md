# Write a TrimTo audit rule

A rule answers one question about one subject. For example, does a file contribute enough startup text to deserve review? Write that check once. An adapter for each agent supplies the same facts, and the core attaches evidence, handles missing data and credits the author.

This is a **development kit with synthetic examples**. Both cutoffs are teaching values. Neither rule is calibrated. No agent, account, network connection or paid trial is needed.

## Try it

Use Node.js 22.18+ with native TypeScript stripping. Tested on 22.22.2. Run these commands from the TrimTo directory. No install step is needed.

```sh
cd rule-kit
npm run rules
npm run demo -- instruction-bloat
npm test
```

| If you want to… | Start here |
|---|---|
| Check a single count | [Threshold rule](rules/instruction-bloat/rule.ts) and [five cases](rules/instruction-bloat/cases.json) |
| Combine several facts | [Predicate rule](rules/retry-loop/rule.ts) and [four cases](rules/retry-loop/cases.json) |
| Add a field or understand what is enforced | [Field registry and evaluator](src/rule.ts) · [Contract tests](test/contract.test.mjs) |
| Verify the behavior of a rule across two inputs | [Evidence tests](test/evidence.test.mjs) |

## How the user's agent uses a rule

TrimTo supplies evidence. The agent reads the relevant source, checks for false positives, ranks the findings and **writes the audit report before editing**. It makes a scoped change, repeats the audit and checks behavior, then writes a separate verification note. Each report should distinguish measured facts, agent interpretation and open questions.

1. Inspect the [baseline evidence](test/fixtures/agent-audit/before.json). Look for the rule revision, subject and measured bytes.
2. Compare the [edited fixture](test/fixtures/agent-audit/candidate.txt) with the original from `node evidence-demo.mjs --sample`.
3. Inspect the [new evidence](test/fixtures/agent-audit/after.json). The size check clears, but cost and task outcomes are still unknown.

```sh
npm run --silent evidence:demo
npm run --silent evidence:demo -- --stdin < test/fixtures/agent-audit/candidate.txt
```

The commands emit evidence only. They model a single synthetic file with no truncation or imports. They do not start an agent, write a report, edit a file or measure actual savings.

Rules can optionally add `followUp` with two short strings. Use `preserve` for behavior that must survive a change and `verify` for suggested checks. See the [instruction example](rules/instruction-bloat/rule.ts). Only matches receive these hints. The agent must treat them as advice, keep existing acceptance criteria and respect user approvals.

## Your first rule

Create a working copy of the threshold example. Run the following from `rule-kit/`.

```sh
npm run new:rule -- large-output
npm run test:rule -- large-output
```

The generator creates `rules/large-output/rule.ts` and `cases.json`. The initial green test checks the copied example. To make it your own, replace the **two files** below. Substitute your public handle for `YOUR-NAME`.

### 1. Describe the check in `rule.ts`

```ts
import { threshold } from '../../src/rule.ts'

export default threshold({
  id: 'large-output',
  revision: 1,
  authors: ['YOUR-NAME'],
  title: 'Large tool result',
  scope: 'tool',
  metric: 'outputBytes',
  atLeast: 16384,
  reason: 'A delivered tool result reached the review threshold.',
  advice: 'Show the failing lines first and keep a way to retrieve the full output.',
})
```

The helper uses inclusive `>=`. It derives `requires` and only flags a suspicion. Pick one unit and document its meaning. The example cutoff of 16,384 bytes illustrates a boundary. A full compiler diagnostic may be worth every byte.

### 2. Explain the boundary in `cases.json`

```json
[
  {
    "name": "at the review threshold",
    "input": { "scope": "tool", "agent": "codex", "subject": "call-1", "facts": { "outputBytes": 16384 } },
    "expect": { "state": "suspected", "evidence": { "outputBytes": 16384 } }
  },
  {
    "name": "one byte below",
    "input": { "scope": "tool", "agent": "claude-code", "subject": "call-2", "facts": { "outputBytes": 16383 } },
    "expect": { "state": "clear" }
  },
  {
    "name": "only stdout size is known",
    "input": { "scope": "tool", "agent": "agy", "subject": "call-3", "facts": {}, "gaps": { "outputBytes": "unsupported" } },
    "expect": { "state": "unknown", "gaps": [{ "field": "outputBytes", "code": "unsupported" }] }
  }
]
```

### 3. Check the result

```sh
npm run test:rule -- large-output
npm run demo -- large-output
npm test
```

Expect `PASS large-output  3 cases + 1 missing-field check`. For each positive case, the test runner removes each required field in turn and checks that the result identifies the missing field. Keep a hand-written example for gaps specific to your rule.

Inspect the author, subject, observed value and advice in the demo. Change 16,384 to 16,385 in the rule and rerun the tests. The first case should fail by name. Restore the cutoff before opening a PR.

## When one threshold is insufficient

Use `npm run new:rule -- my-check retry-loop` to start from a predicate. Keep the metadata and replace the condition. The [full example](rules/retry-loop/rule.ts) uses these fields.

```ts
scope: 'retry',
requires: ['consecutiveFailures', 'madeProgress', 'expectedPolling'],
onMatch: 'suspected',
matches: ({ consecutiveFailures, madeProgress, expectedPolling }) =>
  consecutiveFailures >= 3 && !madeProgress && !expectedPolling,
```

The predicate receives a frozen copy of only its declared primitive fields. It must return a boolean synchronously. Keep it deterministic and free of file access, network requests, imports of agent clients, timers, subprocesses and mutable state. Use `found` only for directly established violations of a precise policy. Indicators of possible waste use `suspected`.

## Fact dictionary for this prototype

Each observation has a scope, an agent identifier, a local subject reference, facts and optional gap reasons. Adapters are responsible for grouping and authorization before evaluation. The kit consumes fixtures in that format. No production adapter is included.

| Field | Meaning |
|---|---|
| `instruction.fileBytes` | Full UTF-8 file size, before selection or truncation. |
| `instruction.startupBytes` | UTF-8 bytes from this file selected for initial context under one resolved configuration. Count selected source ranges once per file. Exclude conditional content and attribute imports to their own files. Zero requires positive evidence of exclusion or empty content. This is a static estimate. |
| `tool.outputBytes` | UTF-8 bytes of text delivered to the model for one tool result, after filtering. Raw command output alone is insufficient. |
| `retry.consecutiveFailures` | Count in a sequence grouped by session, tool, normalized arguments and error class. A success or changed operation ends the sequence. |
| `retry.madeProgress` | A relevant state change occurred between attempts, such as a file edit. Missing change tracking leaves this field unknown. |
| `retry.expectedPolling` | A known tool or workflow contract identifies this sequence as polling. Absence of a contract alone cannot establish false. |

Counts are non-negative safe integers. Flags are booleans. If a value is unavailable, omit it and optionally add a field-specific gap of `missing`, `unsupported`, `restricted` or `incomplete`. Contradictory or malformed fields yield `invalid`. Request a new field by proposing its scope, unit, meaning, source, edge cases and fallback behavior. Keep agent-specific parsing out of rules.

| Situation | Result |
|---|---|
| Different scope | Skipped. The rule receives no observation. |
| Required evidence unavailable | `unknown` with gaps and advice, before the predicate runs |
| All evidence present and predicate false | `clear` for this check and subject only |
| Predicate true | `suspected` or `found`, with rule ID, revision, authors, evidence and advice |
| Invalid rule, exception, async or non-boolean result | Development test fails. A future production host should isolate the failure and mark the assessment unavailable. |

## Before submitting

Use this short rule card in a proposal or pull request. A reviewer should be able to predict the result for a new example without reading the agent's logs.

```md
## What does this rule check?
One question, one subject, and the scope of the evidence.

## When should it fire?
Required fields, units, exact condition, boundary and reason for the cutoff.

## When should it stay quiet or abstain?
One legitimate lookalike, one missing field, and any unsupported configurations.

## What should a developer try?
One specific change and a quality check that could reveal a regression.

## How can a reviewer reproduce it?
Fixture paths, test command, expected evidence and limitations.
```

- Keep one stable lower-case ID per question. Match the folder name, increment the revision for changes to behavior or meaning, and include author credit.
- Include a hit with exact evidence, a realistic non-hit and a gap with the exact field and code. Add a boundary case and the most plausible false positive. Use synthetic IDs and values. Never submit private logs, credentials or prompts.
- Explain what the check can establish, how it can mislead, what to try, and how to check quality afterwards. The user's agent prioritizes findings and makes authorized changes. Keep cost calculations and trial verdicts outside the rule.
- Run `npm test`. With TypeScript 5.9 installed, also run `tsc -p tsconfig.json`. Native TypeScript execution alone does no static type checking.
- Reviewers check scope, data minimization, evidence, attribution, advice, and calibration separately. Passing example cases demonstrates behavior only. The maintainer decides which reviewed revisions ship.

**Trust boundary.** The development commands import executable TypeScript from the kit's own rule folders. They assume a trusted checkout. An immutable input is no security sandbox. Do not execute unreviewed contributions with secrets or load rules from audited repositories. The proposed release bundles reviewed rules only.

## Score a rule against independent labels

Use a trusted source checkout. Have an independent reviewer label every applicable sample for actionability before seeing predictions. Keep held-out projects separate from rule development. Freeze the source commit, rule revision, sampling plan, minimum sample sizes and targets before scoring. Keep the private dataset outside Git. Here is a synthetic example.

```sh
npm run --silent score:rule -- instruction-bloat <<'JSON'
{
  "ruleId": "instruction-bloat", "revision": 1, "scope": "instruction",
  "rows": [
    {"id":"sample-a","agent":"claude-code","convention":"claude-md","actionable":true,"facts":{"startupBytes":9200}},
    {"id":"sample-b","agent":"claude-code","convention":"claude-md","actionable":false,"facts":{},"gaps":{"startupBytes":"restricted"}}
  ]
}
JSON
```

Run from `rule-kit/`. Supply a single UTF-8 JSON document up to 8 MiB. Use unique opaque row IDs. IDs, agent names and convention names use the same lowercase slug syntax as rule IDs. Map private identifiers to short aliases such as `row-1` and `row-2`. Supply only registered facts and optional gap codes (`missing`, `unsupported`, `restricted`, `incomplete`, `invalid`). Missing or invalid required measurements remain unknown. Trusted rule code executes in the local process. Keep prompts, paths, logs and credentials out of the dataset.

Each agent and convention gets separate counts and ratios. Precision divides actionable hits by all hits. Recall divides them by all actionable rows, including unknowns. Coverage divides rows with a decision by all rows. A zero denominator gives `null`. Each unknown row counts once per distinct reason. The example has precision 1 and coverage 0.5. Only represented groups appear, so check the group list against the sampling plan.

The command runs the checked-out rule's predicate. For the example that means the 8,192-byte cutoff, regardless of any earlier CLI audit options. It cannot verify label independence, sample selection or representativeness. A score never marks a rule calibrated.
