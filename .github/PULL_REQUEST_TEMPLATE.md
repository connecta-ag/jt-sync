## Summary

<!-- One topic per PR: what changes and why? -->

## Checklist

- [ ] `pnpm test` passes (`verify:hygiene`, `docs:check`, `typecheck`, `sync:test`, `ui:test`) and `pnpm build` + `check-config` pass
- [ ] New behavior includes failure-case tests, with synthetic data only (no secrets, real IDs, or personal paths)
- [ ] Backend invariants preserved: zero backend npm runtime deps, `WriteGate` single write path, zero provider deletions
- [ ] Documentation updated for any changed env var, CLI command, config key, or behavior (or no doc impact: <!-- reason -->)
- [ ] UI changes (if any): verified in light and dark mode with 0 console/CSP errors
