Closes #

**What changed**


**How it was tested**


- [ ] `npm run typecheck` and `npm test` pass, and new behaviour has a test
- [ ] Amounts stay `bigint` end to end
- [ ] If `src/engine/math.ts` changed: it still matches the contract's `math.rs`
- [ ] If a notice payload changed: noted above, because its hash changes
- [ ] New migration file, no edits to released ones
