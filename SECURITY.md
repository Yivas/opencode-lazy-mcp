# Security

## Supported versions

| Line | Support |
| --- | --- |
| `main` | Reference code: the metadata cache and the host adapter, no lifecycle yet |
| Software releases | None published or supported |

The code on `main` is not a supported release. It reads and writes metadata through
`ctx.storage`; it does not start or stop processes yet. The planned lifecycle will start MCP
servers that the user has already configured, and that part, once written, is the security boundary
that matters here.

## Reporting

Use [GitHub private vulnerability reporting](https://github.com/Yivas/opencode-lazy-mcp/security/advisories/new)
for sensitive findings involving this repository. Do not publish exploit details or private data in
issues or pull requests. If the private form is unavailable, open an issue asking for a private
contact without disclosing the finding.

Include the affected commit or file, environment, a minimal sanitized reproduction, impact and any
workaround. Remove tokens, credentials, personal information, conversations, private endpoints and
MCP server configuration with real values. Do not attach complete session logs.

The maintainer will assess scope, request missing evidence when needed, and coordinate a correction
or disclosure. No response deadline, bounty, CVE assignment or embargo is promised. Findings in
OpenCode, MCP servers or other dependencies belong to their maintainers unless this repository
contributes to the problem.
