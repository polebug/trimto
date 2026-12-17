# TrimTo

TrimTo helps your coding agent investigate where tokens go. Run an offline audit, let your agent write a report, then check a proposed change. A reduction in instruction bytes is a lead to investigate. Verifying savings also requires real usage and task results.

## Support and maintenance

**Private alpha.** Use the [pilot guide](PILOT.md) to install the private tarball, check an authorized project and export a report. Runtime dependencies ship inside the private tarball. The bundled demo runs after installation with `trimto demo`. Node 22.18.0 was checked on macOS and Linux arm64. The local model experiment was tested on macOS with Node 22.22.2.

| Capability | Current coverage | Limits |
|---|---|---|
| Claude Code audit | Default project root files, one instruction size rule | Static, uncalibrated. Unresolved imports and competing sources remain unknown. |
| Claude Code usage | Filtered request attributes or terminal OTLP JSON logs | Standard token prices for selected model IDs. No automatic collection or invoice verification. |
| Agent integration | CLI sessions and MCP stdio on POSIX | Operator grants one project and private store. MCP clients may send metadata to their model. |
| Task comparison | Experimental Claude Code with local Ollama on macOS | Explicit instruction input and exact answer checks only. No paid runner. |
| Codex and agy | In development | No runtime adapters or cross-agent totals in this build. |

For a private build, start from a fresh source archive of the reviewed commit. Run `npm ci --ignore-scripts` and `npm pack` there. Inspect the archive, record its SHA-256 digest and test the offline installation before sharing it. Reusing a development directory can include obsolete output or modified dependencies.

The maintainer reviews bundled rules, log mappings and rates. Submit a minimal synthetic regression test with a change. Preserve unknown and partial data when a provider changes format. Document the event source, client version and counter semantics. For rates, cite the provider, effective scope and date, update the snapshot ID and include independent unit examples. Use the rule kit in the source checkout to scaffold and test a rule. Do not include project files or account logs in contributions.

## Try the demo

From the source checkout, use Node.js 22.18 or newer.

```sh
npm ci
npm run demo
```

The installed `trimto demo --json` labels its prewritten text as `exampleNotes`. An actual session export keeps agent-written text under `agentDrafts`.

The source demo creates two temporary directories, runs the compiled CLI, then removes the directories. One contains a synthetic instruction file with a repeated paragraph. The other keeps one copy.

```text
Startup instructions  9506 B → 361 B
Change  -9145 B
  modified  CLAUDE.md  suspected → clear  -9145 B
Task quality and cost savings are unverified.
```

## Inspect a project

Run from the TrimTo checkout. The project argument defaults to the current directory.

```sh
npm run build
node dist/src/cli.js audit /path/to/project
node dist/src/cli.js audit /path/to/project --threshold 8192 --compact
node dist/src/cli.js audit /path/to/project --threshold 8192 --json
node dist/src/cli.js recheck /path/to/project /path/to/candidate --threshold 8192
```

Use `npm run --silent dev -- audit /path/to/project` during development. The `--json` option works on demo, audit, recheck and usage. Findings are data, so a completed scan can return exit code zero with coverage gaps. Check the reported states and gaps.

For a short agent response, use `--compact` on `audit` or `recheck`. It emits JSON even without `--json` and takes precedence when both flags are present. The compact formats keep the original audit fingerprints, byte counts, file states, issues and coverage gaps. They list the active rule and threshold once. A recheck also includes every change and the combined delta. Use `--json` alone for per-file hashes, explanations and guidance.

1. **Audit first.** Inspect file sizes and coverage. Supply a positive `--threshold` in bytes to enable the inclusive per-file rule. The demo uses 8,192 as a teaching value. Without a threshold, measurable files are `unrated`.
2. **Write the report.** Your agent reviews the source with your permission, explains what seems wasteful, and lists the behavior and tasks to preserve. TrimTo outputs evidence and suggested checks. It does not execute suggestions.
3. **Propose a change.** Keep the baseline intact. Send one replacement over stdin or ask the agent to edit a separate, authorized copy for multi-file changes, additions or deletions.
4. **Recheck.** Both modes report per-path changes and the combined byte delta, even if the per-file rule state stays the same. Check representative tasks separately before adopting a change.

### Preview a single edit

Use `-` to compare a replacement in memory. Pass the fingerprint from `audit --compact` or `audit --json`, the exact path of a readable file listed there and its complete proposed text. A file marked `readable` can still have unknown startup bytes. The agent can pipe this JSON directly to TrimTo.

```json
{"fingerprint":"<audit fingerprint>","path":"CLAUDE.md","text":"Run the required tests.\n"}
```

```sh
node dist/src/cli.js recheck /path/to/project - --threshold 8192 --compact < proposal.json
```

Use the same threshold as the audit, or omit it on both commands. TrimTo scans the baseline again and rejects stale evidence. The fingerprint covers the selected instructions, reported gaps and threshold. It cannot identify a project, detect changes outside that scope or authorize edits. Keep proposals private.

- An empty string leaves an empty file. Use a separate directory to test deletion. Pass `./-` for a directory named `-`.
- Supply up to 8 MiB of UTF-8 JSON. Stdin rejects replacement text over 1 MiB or containing NUL. Directory comparisons mark such files as unresolved.
- To preview another edit against the same baseline, reuse `before.fingerprint`. The `after.fingerprint` identifies the proposed version. After editing the project, run `audit` again.

### Scope and limits

- The selected directory is the launch root. The scanner considers `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`. With no primary entries it checks `AGENTS.md` and `.claude/AGENTS.md` under the default fallback assumption. The [Claude Code instruction guide](https://code.claude.com/docs/en/memory) explains version and configuration differences.
- Parent, user, managed and nested instructions, settings, plugins and runtime loading are outside this projection. An existing `.claude/rules` directory, two competing primary files, or an unresolved source prevents an exact total.
- Simple email addresses, single-line code spans in plain top-level paragraphs and the bodies of simple closed Markdown fences count as literal text. Ambiguous `@` signs leave startup size unknown. This includes nested blocks, table-like paragraphs, mixed fences and files over 64 KiB. No import target is opened. Compare fingerprints only within the same TrimTo version.
- Inputs must be plain UTF-8 files at most 1 MiB each. The scanner refuses linked or special entries. Use a stable local copy. The read checks do not provide isolation from a process concurrently changing the filesystem.
- File size includes the UTF-8 BOM. Selected bytes exclude it and preserve line endings. A normalized digest distinguishes line-ending and BOM edits. No instruction body or absolute project path appears in the evidence. File fingerprints can still identify known content. Keep output private.
- `suspected` flags a file for review. Size alone cannot establish waste. `clear` means a measured file was below the chosen threshold. `unknown` indicates missing evidence. Removal, fallback or a missing directory is never a verified fix. A content fingerprint helps compare evidence across runs. No persistent baseline is created.

## Check request counts

`usage` consumes **one account's flattened Claude Code API request attributes** on standard input. Each line must contain one JSON object. This is a narrow input contract for exported events, independent of the static audit. Use `--otlp` for an OTLP JSON log export. Session transcripts are unsupported. See [Claude Code request events](https://code.claude.com/docs/en/monitoring-usage#api-request-event).

```sh
echo '{"event.name":"api_request","request_id":"example","model":"example","input_tokens":30,"cache_read_tokens":60,"cache_creation_tokens":10,"output_tokens":8,"cost_usd_micros":230}' | node dist/src/cli.js usage --json
```

For a private [OTLP JSON log export](https://opentelemetry.io/docs/specs/otlp/), supply one export envelope per line from a single Claude Code account and time window. Filter the export before sharing it with TrimTo.

```sh
trimto usage --otlp --json < claude-logs.jsonl
```

The importer accepts the terminal service `claude-code`, reads `resourceLogs[].scopeLogs[].logRecords[].attributes` and selects `api_request` events. It ignores unrelated named events. Malformed envelopes, foreign resources, ambiguous selected attributes, missing request IDs and API errors increase `invalidRows` and suppress combined estimates. The importer cannot detect missing events, verify the account boundary or prove completeness. Tested with synthetic activity from terminal version 2.1.336. Other versions may use different event names and counters. The JSON report includes `format` set to `otlp-jsonl` or `flat-jsonl`. It does not persist raw exports or enable telemetry.

The flattened example yields 100 input tokens, including 60 reads and 10 writes, plus 8 output tokens. The optional client estimate is in millionths of a US dollar. It is separate from actual billing.

- The input limit is 8 MiB. Supply a single export from one source and account. The CLI does not discover credentials, collect raw prompts, enable logging or fetch prices.
- An in-memory SQLite table deduplicates request IDs during the invocation. Identical selected counters count once. Conflicting IDs are excluded entirely. Counters remain partial if records are invalid, lost or interrupted. Missing estimates, invalid rows, conflicts and interrupted responses suppress the combined estimate.
- Node 22 may write an experimental SQLite warning to stderr. JSON is on stdout.

## Contribute

In a source checkout, follow the rule author guide in `rule-kit/README.md`. The CLI and tutorial share the threshold definition in `rule-kit/rules/instruction-bloat/rule.ts` and the evaluator in `rule-kit/src/rule.ts`. The CLI only imports reviewed modules bundled with TrimTo. Development commands execute TypeScript in your trusted checkout.

```sh
npm test
npm --prefix rule-kit run rules
npm --prefix rule-kit run test:rule -- instruction-bloat
```

The budget forecast in `src/core/budget.ts` is a tested scheduling heuristic for paired trials. It cannot authorize spending or enforce a cap. Paid execution and automatic adoption are unavailable.

### Price observed tokens offline

`usage` also reports a standard global token-only estimate at [Anthropic list prices](https://platform.claude.com/docs/en/about-claude/pricing). The bundled snapshot in `src/core/prices.ts` covers three exact model IDs. It reprices all submitted requests at the same rates. It excludes add-ons, region premiums, discounts and subscriptions. The client estimate and actual billing remain separate.

`tokenEstimate.nanoUsd` is an exact decimal integer string in billionths of a US dollar. Missing models, fast mode, unknown cache write lifetimes and incomplete records suppress the total. Only an explicit `speed: "normal"` is priced. Other or missing speed values leave counts available. For writes, supply both `cache_creation_5m_tokens` and `cache_creation_1h_tokens` matching the total. A missing duration breakdown leaves observed counts available.

Use `trimto usage --rates prices.json --json < requests.jsonl` to replace the whole table for one invocation. Supply nonnegative integer billionths of a dollar per token. The output identifies a local table by digest. Model IDs are matched exactly, including provider prefixes. Use a regular UTF-8 file up to 1 MiB with a simple filename.

```json
{"example-model":{"input":1000,"read":100,"write5m":1250,"write1h":2000,"output":5000}}
```

## Keep the audit and the agent's report together

On macOS or Linux, run `trimto session <project> --store <directory> --threshold 8192` once per JSON request. Use the same threshold throughout. Choose a dedicated private directory outside the project with an existing trusted parent. TrimTo creates it with mode 0700 if needed. A local SQLite database retains the evidence, agent drafts and complete proposed text in plain text. Keep it private, use a stable filesystem and remove the directory when finished. Local IDs detect mismatches. They grant no permission or protection against another process with the same OS access.

Send `{"name":"audit_summary","arguments":{}}` on stdin. The response includes a project-specific snapshot ID. Use that ID with the following operations.

| Operation | Arguments | Result |
|---|---|---|
| `get_evidence` | snapshotId, path | One file's metadata and assessment |
| `submit_report` | snapshotId, text | reportId for the agent's initial report |
| `propose_change` | snapshotId, reportId, path, text | candidateId and static comparison |
| `propose_trial` | candidateId | Check input eligibility on macOS without scheduling |
| `get_result` | candidateId, optional resultId | References, comparison and any selected local result |
| `submit_verification` | candidateId, text, optional resultId | verificationId for an agent note |

The agent should deliver the report before proposing an edit. Submit only authorized text. Reusing a proposal is idempotent. To export JSON, add `--export <verificationId>` to the session command before changing the project. The `agentDrafts` field contains unverified prose. Only the program supplies `facts`. A changed baseline or mismatched threshold requires a new audit. Sessions never write the proposal to your project.

For a terminal summary, append `--summary` to `session --export <verificationId>` with the same project, store and threshold. The summary omits all agent prose. It shows only the selected comparison and reports any linked local attempts, cache-inclusive input tokens, output tokens and illustrative costs. Incomplete runs retain observed counts but the summary withholds cost per pass. Per-pass costs appear as exact fractions in billionths of USD. Use the full JSON to check the rates, per-attempt counters and evidence behind each number.

Session stores limit each new database to 16,384 pages (normally 64 MiB). Export before the limit and start a new store when full. The database file uses mode 0600. The experimental SQLite warning, if present, goes to stderr.

## Connect an agent over MCP

Configure an MCP stdio client to launch an installed TrimTo binary with absolute paths. Choose the project and private store yourself. Start a fresh server when changing access.

```json
{
  "mcpServers": {
    "trimto": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/node_modules/trimto/dist/src/cli.js", "mcp", "/path/to/project", "--store", "/private/path/trimto-state", "--threshold", "8192"]
    }
  }
}
```

Try asking your agent to **audit startup instructions, show the report first, preview one replacement, and explain remaining uncertainty**. The tools correspond to the session operations above. The host grants that client access to one project's audit metadata and the ability to save private proposals and notes. No tool selects a new directory, retrieves source text, edits the project, approves spending or launches a trial. Keep the store and launch configuration outside the project and close the process to end access.

TrimTo uses local pipes. Your MCP client can send returned evidence to its model provider. Review its permissions and allow only trusted clients. A client with its own shell or filesystem access can act outside these tools. Agent notes and suggestions are untrusted data.

The MCP transport accepts up to 8 MiB of buffered UTF-8 and closes on invalid encoding or overflow. Report notes accept ordinary text and basic emoji. Invisible formatting characters, including joiners in some compound emoji, are rejected.

## Pilot two local instruction variants

The experimental `trial` command compares **explicitly supplied instructions** in Claude Code on macOS with a local Ollama model. No paid provider is supported. It tests exact text answers with tools disabled. It cannot verify automatic project discovery, edits to code or the behavior of a hosted model.

Use a trusted Mac and test data you are willing to show in the terminal. The tested setup used Claude Code 2.1.336 at `/opt/homebrew/bin/claude`, Ollama 0.34.1 and an already installed `qwen3:4b-instruct-2507-q4_K_M`. From this checkout start the [local-only server example](examples/local-ollama.sh) with `sh examples/local-ollama.sh`. Stop if port 42482 is occupied. Keep this server in the foreground. You must control the loopback service, binaries, local model and terminal. The macOS sandbox profile restricts client networking to the per-attempt loopback listener. This setup cannot protect against other processes with the same account, a malicious service or a modified host.

Use a session candidate that changes only a single resolved root `CLAUDE.md`. Both versions must be nonempty and at most 16 KiB. Keep the same threshold as the session. Start with the [task pack example](examples/local-tasks.json) and replace its two questions and expected answers with your own. Compare using a separate trusted interactive terminal.

```sh
trimto trial /path/to/project --store /private/path/trimto-state --threshold 8192 \
  --candidate "$candidateId" --tasks tasks.json
```

Read both instruction texts, expected answers, client and model digests and the reference rates before typing the displayed confirmation. Other input cancels. Only the instructions and task prompt go into a clean test directory and model call. Each attempt sends one tool-free request and checks the instruction suffix, prompt, client counters and final local usage event. A failed check stops the run. The command can query the local model inventory before confirmation. It never accepts a paid endpoint, shell task or agent-supplied pass result.

- Add `"requiredLines": ["Always run lint."]` at the top level of the task pack to protect exact lines during a comparison. The terminal checks both versions before contacting the model server. A missing line stops the trial. Each line must occur at least once. Order and repetition do not matter. Copy the whole line, including list markers. Case, Unicode normalization and surrounding spaces matter. Line endings may differ. Use 1–32 distinct, nonblank lines up to 4,096 UTF-16 code units each, without control characters (including tabs), format characters or line separators. Omit the field to skip this check.
- The operator chooses the lines. The confirmation includes them, and the result records only their count. This check cannot detect contradictory guidance, a move into an example or a change in meaning. Review the complete candidate and keep independent behavioral tests.
- The pack allows 1–12 unique task IDs. Each task runs once per variant, alternating the starting variant. Whitespace at each end of the answer is ignored. Loss of any previously passing task blocks improvement unless you explicitly set its `allowLoss` and set the overall `maxPassLoss` before the run.
- The example rates are **illustrative** billionths of USD per token. `input` excludes cache reads, `read` counts them separately. `stopAtNanoUsd` pauses scheduling when the previous highest cost times the remaining attempts in the pair would exceed the remaining reference budget. The first attempt has no observed bound. This forecast can overshoot.
- The JSON result lists attempts, gaps, gains and losses. Unit cost includes failed attempts, divided by passes. No baseline pass, uncertain loading or missing costs give `incomplete`. With zero baseline passes, new results omit unit costs for both arms. A blocked loss, zero candidate passes or higher cost per pass without more passes gives `regressed`. A lower cost per pass within tolerance is `promising`. Other results are `unchanged`. Cache warmth and model variability can skew a single pair. Never infer actual bills or automatically adopt an edit.

A completed final attempt may exceed the reference forecast. The result flags this with `referenceExceeded`. Partial runs that pause before another attempt remain incomplete. The pilot requires the final Ollama stream event counters and a single matching copy of the supplied instructions in the system message. Incompatible responses stop the comparison.

### Link a local result to an agent report

On macOS, `propose_trial` checks whether the candidate instructions are eligible. It cannot start a process or select tasks. The trusted operator separately chooses the tasks and confirms `trial`. Each invocation creates a fresh plan ID. Keep the terminal output private.

1. Use the trial's final `resultId` with `get_result` and the same `candidateId`. Before each launch, the terminal prints a private checkpoint ID on stderr. If interrupted, pass the latest available checkpoint as `resultId` to see earlier attempts marked incomplete. TrimTo never retries a crashed attempt.
2. The agent sends its verification note with both IDs using `submit_verification`. A missing `resultId` creates a static-only note. The archive keeps task IDs, tolerances, digests, reference rates and program results. It omits task prompts, expected answers and model replies. Sharing a result ID with a configured agent lets it retrieve this metadata for that candidate.
3. Export the verification with `session --export`. The selected immutable result appears under `localTrial` beside static `facts` and separate `agentDrafts`. Keep the same baseline until export. The export covers the selected run only. The operator should examine other runs and disclose conflicting results before deciding.
