// The only place that touches the host API.
//
// OpenCode's plugin context is not documented and can change between versions,
// so the rest of the plugin talks to the small ports defined here instead of to
// `ctx` directly. Everything is checked at runtime: a host that does not expose
// what we need should produce a clear error, not a mysterious failure later.

/**
 * @typedef {object} HostStorage
 * @property {(key: string) => Promise<unknown>} get
 * @property {(key: string, value: unknown) => Promise<unknown>} set
 * @property {(key: string) => Promise<unknown>} remove
 * @property {(options: { prefix: string }) => Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }> }>} scan
 */

/**
 * Turn the host storage into the port the cache expects, or fail loudly.
 *
 * @param {unknown} storage
 * @returns {import("./storage-port.js").StoragePort}
 */
export function storagePortFrom(storage) {
  if (!storage || typeof storage !== "object") {
    throw new TypeError("opencode-lazy-mcp: the host did not expose ctx.storage");
  }
  const host = /** @type {HostStorage} */ (/** @type {unknown} */ (storage));
  const { get, set, remove, scan } = host;
  for (const [name, method] of Object.entries({ get, set, remove, scan })) {
    if (typeof method !== "function") {
      throw new TypeError(`opencode-lazy-mcp: ctx.storage.${name} is not available`);
    }
  }
  return {
    get: (key) => host.get(key),
    set: (key, value) => host.set(key, value),
    remove: (key) => host.remove(key),
    scan: async (options) => {
      const result = await host.scan(options);
      if (!result || !Array.isArray(result.entries)) {
        // A silently empty answer would look like "no cached servers" forever.
        throw new TypeError("opencode-lazy-mcp: ctx.storage.scan returned an unexpected shape");
      }
      return { entries: result.entries };
    },
  };
}
