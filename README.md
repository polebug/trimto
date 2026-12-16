# TrimTo

TrimTo helps developers investigate token use in AI coding agents. A rule checks a small set of facts and returns the evidence behind its result. Your agent can use that evidence to write an audit, make a scoped change and check the outcome.

This repository contains the **rule development kit**. It runs offline with synthetic data. The examples cover large startup instructions and repeated failures without progress. Live log imports, billing and agent execution are outside the kit.

## Run the examples

Use Node.js 22.18+ with TypeScript stripping enabled. No dependencies or API keys are required.

```sh
cd rule-kit
npm test
npm run rules
npm run --silent evidence:demo
```

The demo flags a large instruction file. Compare it with the same file after removing repeated text.

```sh
npm run --silent evidence:demo -- --stdin < test/fixtures/agent-audit/candidate.txt
```

The finding changes from `suspected` to `clear`. The demo measures bytes. Actual token use, cost and task quality require separate evidence.

## Write a rule

Follow the [rule author guide](rule-kit/README.md) to scaffold a rule, define its inputs and add positive, negative and missing-data tests. Use synthetic examples that another developer can reproduce without access to your project.

Rule modules run as local TypeScript. Run the developer commands only in a trusted checkout.
