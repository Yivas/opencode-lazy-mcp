// opencode-lazy-mcp: lazy lifecycle for local MCP servers in OpenCode.
//
// This entry only wires the pieces that exist so far. The cache is built on the
// host storage; the lifecycle and the tool surface arrive in later phases, and
// until they do the plugin deliberately does nothing visible.

import { createCache } from "./src/cache.mjs";
import { storagePortFrom } from "./src/host.mjs";

export default {
  id: "opencode-lazy-mcp",
  /**
   * @param {{ storage?: unknown }} ctx
   */
  setup(ctx) {
    const storage = storagePortFrom(ctx?.storage);
    const cache = createCache({ storage });
    // Phases 4 and 5 consume this cache; keeping it in the closure now means the
    // wiring is exercised by the plugin being loaded at all.
    void cache;
  },
};
