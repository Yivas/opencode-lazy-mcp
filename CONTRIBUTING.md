# Contributing

The metadata cache and the adapter to the host storage are in place; the lifecycle itself is not.
Documentation corrections, scoped proposals and focused fixes are welcome through
[issues](https://github.com/Yivas/opencode-lazy-mcp/issues) and pull requests. Discuss a change to the
runtime design in an issue before writing code, so the supported OpenCode version and the evidence
stay in step.

Search existing issues first. For a documentation problem, include the file or link, what it says,
and what should change. For a proposal, include the exact OpenCode version or revision, the public
plugin or MCP API involved, and the user-visible behavior. No software baseline is supported yet; do
not report untested compatibility as established behavior.

Keep each pull request focused. Explain the reason, list the files changed, check relative links,
and run `npm run check` before pushing: it runs Biome, `tsc --noEmit` and the `node:test` suite. There
is no build step and there are no runtime dependencies; do not add either, nor installation claims,
without a concrete reason in the issue.

Remove credentials, private endpoints, personal paths, MCP server configuration with real values,
conversations, prompts and session logs from all submissions. Send sensitive findings through
[SECURITY.md](SECURITY.md). Participation follows the [Code of Conduct](CODE_OF_CONDUCT.md).
Contributions are made under the repository's [MIT License](LICENSE); retain notices required by any
authorized source material.
