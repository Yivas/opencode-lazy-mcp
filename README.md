# opencode-lazy-mcp

On-demand startup for local MCP servers in OpenCode v2, with a metadata cache so the model
knows a server's tools before it runs.

**Early work in progress.** Feasibility was checked against OpenCode 2.4.2: a plugin can keep a server
declared as disabled and switch it on at runtime, and the model sees its tools on the next request.
What exists today is the metadata cache (`src/cache.mjs`), the thin adapter to the host storage
(`src/host.mjs`), the one-shot enumeration that asks a server for its tools (`src/enumerate.mjs`) and
the plugin entry (`index.mjs`), which builds the cache when OpenCode loads it and does nothing visible
yet. The enumeration is not wired to the cache and the lifecycle does not exist, so there is no
installable package and no release, and no supported OpenCode version beyond the one tested. The
cache stores its snapshots in the host's `ctx.storage`, which is undocumented and may change between
OpenCode releases.

## What it is meant to do

OpenCode starts every enabled MCP server when it loads a project. OpenCode's source suggests that
each open project folder gets its own copy (not yet verified), so even small local servers can add
up, and servers that drive large applications or analysis tools cost memory and startup time even
when the session never calls them. The planned plugin keeps selected servers stopped until they are
needed, starts them after user confirmation, describes their tools from a cache while they are
stopped, and shuts them down after a period without use.

The plugin will only start servers the user has already configured and listed for it. It does not
take commands, arguments or environment values from model output, and it does not widen OpenCode's
permissions.

## Participate

This is a collaborative open-source project under the [MIT License](LICENSE).
[Issues](https://github.com/Yivas/opencode-lazy-mcp/issues) and pull requests are welcome for
documentation corrections and scoped proposals. The runtime design is settled for now: servers stay
declared as disabled and the plugin switches them on at runtime, so discuss a change to that in an
issue before writing code. See [Contributing](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md).

Report sensitive findings through the process in [Security](SECURITY.md), not in a public issue.
There are no supported software versions or installation instructions at this stage.
