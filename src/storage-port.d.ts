/**
 * Storage port used by the cache. It mirrors the four operations OpenCode gives a
 * plugin through `ctx.storage`, measured on OpenCode 2.4.2, but the cache never
 * depends on the host object itself.
 */
export interface StoragePort {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
  remove(key: string): Promise<unknown>;
  scan(options: { prefix: string }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }> }>;
}
