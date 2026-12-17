# TrimTo private pilot

Use a project you control, with permission to inspect its instructions, logs and task content. Review the checkout or get the private tarball and its SHA-256 digest through your maintainer. Keep the trial data outside version control. No feature sends telemetry to TrimTo.

## First five minutes

Install in a new, trusted directory outside the audited project. Use Node.js 22.18 or later on a POSIX system. The private tarball bundles the runtime dependencies. The demo needs neither a model nor a network connection.

```sh
npm install --prefix "$PWD" --offline --ignore-scripts --no-fund --no-audit --no-update-notifier /path/to/trimto-0.1.0-alpha.1.tgz
export PATH="$PWD/node_modules/.bin:$PATH"
trimto --version
trimto demo
trimto demo --json
```

The example should show 9,506 → 361 startup bytes. It uses synthetic files and prewritten example notes. The CLI does not write an actual audit report for you. With no project instructions it reports a gap.

## Run an authorized audit

1. Select a single project, Claude Code account and log window. Use `trimto usage --otlp --json < export.jsonl` for an authorized, prefiltered OTLP JSON export. Use `usage --json` for flattened attributes. Count duplicate IDs once. Review invalid rows, interruptions and missing prices. Save the output privately. No attempt is made to infer historical costs from today's files.
2. Run `trimto audit /path/to/project --compact --threshold 8192`. Pick a review threshold appropriate for your project. This example value has no calibrated precision guarantee. Confirm whether file selection matches your client settings and working directory.
3. Decide whether to share the resulting metadata with your own agent. Start the [MCP integration](README.md#connect-an-agent-over-mcp) for that project with a new, private store. Use the same threshold. The local service cannot restrict your agent's other tools or network policy.
4. Ask the agent to call `audit_summary` and `get_evidence`, investigate the suspected file with your permission, then deliver a report before suggesting a change. Include the evidence, missing data, potential false positives, priority and required behavior. Have the agent call `submit_report`, then `propose_change`. Check the actual tool results for the returned IDs. Model prose alone is insufficient.
5. Read the proposed text. Reject edits that discard constraints. If there is no useful candidate, keep the report and end the investigation. You can inspect the static comparison via `get_result`. A lower byte count establishes only a smaller static estimate.

## Optional local comparison on a trusted Mac

Read the [local trial limitations](README.md#pilot-two-local-instruction-variants) first. The bundled example questions are for smoke tests only. Use your own representative prompt and a rare critical prompt with exact expected answers. Have a person other than the proposal author set the acceptance rules. Use a dedicated local server with network restrictions and an already installed model. Verify that you own the process on port 42482. Never point it at a paid endpoint.

```sh
sh node_modules/trimto/examples/local-ollama.sh
```

Keep that server in its own terminal. In the installation directory, copy the sample without overwriting existing tasks.

```sh
( umask 077 && cp -n node_modules/trimto/examples/local-tasks.json tasks.json )
```

Edit `tasks.json` to set your own questions, expected answers, illustrative token rates and scheduling threshold. Identify any lines that must remain verbatim. For example, add the following top-level property to a pack for a project whose original instructions include this exact line.

```json
{ "requiredLines": ["Always run lint."] }
```

Choose tasks that exercise these requirements without restating them in the question. Review the entire edit for changed meaning even if all required lines remain.

Obtain the candidate ID from the actual tool response. The following example assumes your candidate ID is in `candidateId`.

```sh
trimto trial /path/to/project --store /private/path/trimto-state --threshold 8192 \
  --candidate "$candidateId" --tasks tasks.json
```

Review the displayed plan before entering any confirmation. Cancellation must launch no client. If the comparison stops, keep the latest printed checkpoint. An in-flight attempt can be absent from it. There is no automatic retry. If storage fills up, the final attempt might not be saved.

## Final record

Give the same agent only the candidate and result IDs you want it to inspect. Request `get_result` and check each attempted task, lost passes, gaps, client and model digests, cache use, total reference cost and cost per pass. Ask it to record its own verification note through `submit_verification` with the same IDs. Export before applying the change. First check the program's summary against the agent's advice, then save the full JSON including the agent drafts to a fresh file.

```sh
trimto session /path/to/project --store /private/path/trimto-state --threshold 8192 \
  --export "$verificationId" --summary
( umask 077 && set -C && trimto session /path/to/project --store /private/path/trimto-state --threshold 8192 \
  --export "$verificationId" > private-report.json )
```

Store the corresponding usage summaries separately. Report any earlier failures, task changes and unexpected permissions. A crash, missing measurement or unverified load precludes an improvement claim. There is no automatic edit or adoption. Stop the local server after use. Close your MCP session and remove private state when you no longer need it.

For feedback, share only authorized, redacted facts. Include client and TrimTo versions, the instruction convention, whether the flag was actionable, missing evidence, validation outcomes and which steps needed help. Do not send credentials, raw logs, private tasks or project text.

This pilot tests offline mechanics and a local model. Formal release still requires independent rule calibration and an external participant's own end-to-end task and usage evidence. Paid execution and public release are disabled.
