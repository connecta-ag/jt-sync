## Summary

<!-- What changes and why? One topic per pull request. -->

## Documentation impact

- [ ] Updated affected documentation and ran `pnpm docs:build` + `pnpm docs:check`
- [ ] No documentation impact (reason: <!-- explain why -->)

## Checklist

- [ ] `pnpm test` passes (`verify:hygiene`, `docs:check`, `typecheck`, `sync:test`, `ui:test`)
- [ ] `pnpm build` passes and `node dist/sync/jt-sync.mjs check-config --config docs/config.example.json` succeeds
- [ ] New behavior includes tests covering failure cases
- [ ] No new runtime npm dependency in `apps/sync/` or `apps/ui/server/`
- [ ] No second provider write path, no deletions, no weakened `WriteGate` guard
- [ ] No secrets, real IDs, real Jira sites, or personal data in code, tests, or docs
- [ ] UI changes (if any): verified in both light and dark modes with 0 console/CSP errors
