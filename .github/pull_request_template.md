## Change and reason

Explain the change: a documentation correction, a fix, or the scoped proposal discussed in an issue
before implementation.

## Verification

List checks actually run, links checked, and any compatibility or behavior that remains untested.
`npm run check` runs Biome, `tsc --noEmit` and the `node:test` suite; say if you ran something else
or ran nothing.

## Submission checks

- [ ] The change stays within the discussed scope and does not claim an untested implementation.
- [ ] Links and affected documentation agree with the repository's current state.
- [ ] No credentials, personal paths, prompts, conversations, session logs or real MCP server configuration are included.
- [ ] Required licenses and notices are retained; sensitive findings use SECURITY.md instead of this PR.
