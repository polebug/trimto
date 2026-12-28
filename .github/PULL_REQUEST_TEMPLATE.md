## Summary

<!-- Briefly describe what this PR adds or fixes. -->

## If Adding or Modifying a Detection Rule

- **Rule ID & UX Tier**: <!-- e.g. `L0-25` (`L0`), `L1-06` (`L1`), `L2-13` (`L2`) -->
- **Economic Evidence**: <!-- `E` | `S` | `A` | `L` -->
- **Providers / SDKs**: <!-- e.g. `all`, `anthropic`, `openai`, `google`, `vercel-ai-sdk` -->

### Rule Quality Checklist

- [ ] No arbitrary percentage multipliers (`spend * 0.5`, etc.) — unverified rules emit `economicEvidence: "A"` with `estimatedSavings.microUsdRange = unavailable(...)`.
- [ ] Bilingual copy (`copy.en` and `copy.zh`) is complete with zero `TODO` placeholders.
- [ ] `falsePositiveGuards` are documented and enforced in code.
- [ ] If `L2`, explicit `qualityRisks` are documented and `defaultEvidence === "A"`.
- [ ] If `E` or `S`, `costClaims` are populated to prevent cross-rule double counting.
- [ ] Added paired **True Positive** + **False Positive Guard** tests under `test/rules/`.
- [ ] `npm run typecheck && npm test` passes offline (including `test/rule-contract.test.ts`).
- [ ] Verified zero private company names, secrets, or customer data in code/fixtures.
