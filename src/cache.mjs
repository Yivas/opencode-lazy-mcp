// Metadata cache for a lazy MCP server.
//
// The host does not expose a server's tools while it is stopped, so the cache
// keeps a snapshot taken after a successful enumeration. Everything here works
// on plain values behind a storage port; the host is somebody else's problem.

import { createHash } from "node:crypto";

const VERSION = 1;
const KEY_PREFIX = `opencode-lazy-mcp:v${VERSION}:server:`;

/** Ceiling for one stored snapshot, measured in UTF-8 bytes of its JSON. */
const DEFAULT_MAX_BYTES = 256 * 1024;

/** Per-string ceiling, so one huge description cannot take the whole budget. */
const MAX_STRING = 4 * 1024;

/** Share of the budget the free-text instructions may take. */
const INSTRUCTIONS_SHARE = 0.25;

/**
 * @typedef {object} CacheSnapshot
 * @property {number} version
 * @property {string} serverId
 * @property {string} definitionHash
 * @property {string} capturedAt
 * @property {Array<Record<string, unknown>>} tools
 * @property {Array<Record<string, unknown>>} prompts
 * @property {Array<Record<string, unknown>>} resources
 * @property {string} instructions
 * @property {boolean} truncated
 */

/**
 * Size of a value once serialised, in UTF-8 bytes.
 *
 * @param {unknown} value
 * @returns {number}
 */
function bytesOf(value) {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text === undefined ? "" : text, "utf8");
}

/**
 * Name of an entry, whatever shape it was written in: `NAME=value`,
 * `Name: value` or a bare `Name value`. Every separator is tried, so an entry
 * cannot smuggle a value into the digest by using the "wrong" one.
 *
 * @param {string} entry
 * @returns {string}
 */
function firstName(entry) {
  return entry.trim().split(/[=:]/)[0].split(/\s+/)[0].trim();
}

/**
 * Names of the variables a server is given, whether the host writes them as an
 * object, as a list of `NAME=value` entries, or as a list of `{ name, value }`
 * objects. Only the name survives: the value never enters the digest.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function variableNames(value) {
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (entry === null || entry === undefined) return "";
        if (typeof entry === "object") {
          const named = /** @type {Record<string, unknown>} */ (entry);
          return typeof named.name === "string" ? firstName(named.name) : "";
        }
        return firstName(String(entry));
      })
      .filter((name) => name.length > 0)
      .sort();
  }
  if (value && typeof value === "object") return Object.keys(value).sort();
  return [];
}

/**
 * The part of a definition the cache hashes: the executable, its arguments, the
 * working directory, the URL, and the *names* of environment variables and
 * headers. Environment and header values never reach the digest, so it cannot
 * confirm a secret by guesswork. Arguments and the URL are hashed as written:
 * put credentials in the environment, not in the command line.
 *
 * @param {unknown} definition
 * @returns {Record<string, unknown>}
 */
export function definitionShape(definition) {
  const source = /** @type {Record<string, unknown>} */ (
    definition && typeof definition === "object" ? definition : {}
  );
  /** @param {unknown} value */
  const text = (value) => (typeof value === "string" ? value : null);
  return {
    type: text(source.type),
    command: Array.isArray(source.command) ? source.command.map(String) : null,
    cwd: text(source.cwd),
    url: text(source.url),
    environment: variableNames(source.environment),
    headers: variableNames(source.headers),
  };
}

/**
 * @param {unknown} definition
 * @returns {string}
 */
export function hashDefinition(definition) {
  return createHash("sha256")
    .update(JSON.stringify(definitionShape(definition)))
    .digest("hex");
}

/**
 * Keep a value readable but bounded. Long strings are cut and the cut is
 * reported, because a caller must be able to tell a complete capture from a
 * trimmed one; `__proto__` is written as a plain own property so a hostile
 * schema cannot turn into a prototype assignment.
 *
 * @param {unknown} value
 * @param {{ dropped: boolean }} state
 * @returns {unknown}
 */
function clip(value, state) {
  if (typeof value === "string") {
    if (value.length > MAX_STRING) {
      state.dropped = true;
      return value.slice(0, MAX_STRING);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => clip(item, state));
  if (value && typeof value === "object") {
    const copy = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(copy, key, {
        value: clip(item, state),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return copy;
  }
  return value;
}

/**
 * Shrink a string until its serialised JSON fits the given number of bytes.
 *
 * @param {string} value
 * @param {number} budget
 * @returns {{ text: string, dropped: boolean }}
 */
function clipToBytes(value, budget) {
  if (bytesOf(value) <= budget) return { text: value, dropped: false };
  if (budget <= 2) return { text: "", dropped: true };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bytesOf(value.slice(0, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return { text: value.slice(0, low), dropped: true };
}

/**
 * Take as many items as fit in the remaining budget, one by one. The point of a
 * metadata cache is to keep what a model needs, so items are added until the
 * budget is gone instead of dropping a whole list because its first version was
 * too big. Malformed items are skipped, and skipping counts as data loss.
 *
 * @param {unknown} items
 * @param {number} budget
 * @returns {{ kept: Array<Record<string, unknown>>, bytes: number, dropped: boolean }}
 */
function takeWhileFits(items, budget) {
  if (!Array.isArray(items)) {
    return { kept: [], bytes: 0, dropped: items !== undefined && items !== null };
  }
  /** @type {Array<Record<string, unknown>>} */
  const kept = [];
  let bytes = 0;
  let dropped = false;
  for (const raw of items) {
    const state = { dropped: false };
    const item = clip(raw, state);
    if (state.dropped) dropped = true;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      dropped = true;
      continue;
    }
    const size = bytesOf(item) + (kept.length > 0 ? 1 : 0);
    if (bytes + size > budget) {
      dropped = true;
      break;
    }
    kept.push(/** @type {Record<string, unknown>} */ (item));
    bytes += size;
  }
  return { kept, bytes, dropped };
}

/**
 * Tell a usable snapshot from a damaged or outdated one. The cache is a cache:
 * anything unexpected is treated as absent, never as an error.
 *
 * @param {unknown} value
 * @returns {CacheSnapshot | null}
 */
export function parseSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = /** @type {Record<string, unknown>} */ (value);
  if (candidate.version !== VERSION) return null;
  if (typeof candidate.serverId !== "string") return null;
  if (typeof candidate.definitionHash !== "string") return null;
  if (typeof candidate.capturedAt !== "string") return null;
  if (typeof candidate.instructions !== "string") return null;
  if (typeof candidate.truncated !== "boolean") return null;
  for (const field of ["tools", "prompts", "resources"]) {
    const list = candidate[field];
    if (!Array.isArray(list)) return null;
    const valid = list.every((item) => item && typeof item === "object" && !Array.isArray(item));
    if (!valid) return null;
  }
  return /** @type {CacheSnapshot} */ (candidate);
}

/**
 * @param {object} options
 * @param {import("./storage-port.js").StoragePort} options.storage
 * @param {() => Date} [options.now]
 * @param {number} [options.maxBytes]
 */
export function createCache({ storage, now = () => new Date(), maxBytes = DEFAULT_MAX_BYTES }) {
  /**
   * @param {string} serverId
   * @returns {Promise<CacheSnapshot | null>}
   */
  async function read(serverId) {
    const raw = await storage.get(`${KEY_PREFIX}${serverId}`);
    return parseSnapshot(raw);
  }

  /**
   * Store a snapshot trimmed to the budget. The returned shape says what was
   * actually kept, so a caller can tell a complete capture from a trimmed one.
   *
   * @param {object} input
   * @param {string} input.serverId
   * @param {unknown} input.definition
   * @param {{ tools?: unknown[], prompts?: unknown[], resources?: unknown[], instructions?: string }} input.metadata
   * @returns {Promise<{ stored: true, bytes: number, truncated: boolean, tools: number, prompts: number, resources: number }>}
   */
  async function write({ serverId, definition, metadata }) {
    if (typeof serverId !== "string" || serverId.length === 0) {
      throw new TypeError("opencode-lazy-mcp: serverId must be a non-empty string");
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new TypeError("opencode-lazy-mcp: metadata must be an object");
    }
    /** @type {CacheSnapshot} */
    const snapshot = {
      version: VERSION,
      serverId,
      definitionHash: hashDefinition(definition),
      capturedAt: now().toISOString(),
      tools: [],
      prompts: [],
      resources: [],
      instructions: "",
      truncated: false,
    };
    // Everything except the payload is charged first, exactly as it will be
    // serialised, so the ceiling holds for the stored bytes and not for an
    // estimate of them.
    const envelopeBytes = bytesOf(snapshot);
    if (envelopeBytes > maxBytes) {
      throw new RangeError("opencode-lazy-mcp: the snapshot budget cannot hold its own envelope");
    }

    const instructionsBudget = Math.max(
      2,
      Math.floor((maxBytes - envelopeBytes) * INSTRUCTIONS_SHARE),
    );
    const fullInstructions = typeof metadata.instructions === "string" ? metadata.instructions : "";
    const clipped = clipToBytes(fullInstructions.slice(0, MAX_STRING), instructionsBudget);
    snapshot.instructions = clipped.text;
    snapshot.truncated = clipped.dropped || fullInstructions.length > MAX_STRING;

    const fields = /** @type {const} */ (["tools", "prompts", "resources"]);
    let budget = maxBytes - bytesOf(snapshot);
    for (const [position, field] of fields.entries()) {
      const taken = takeWhileFits(metadata[field] ?? [], budget);
      snapshot[field] = taken.kept;
      snapshot.truncated = snapshot.truncated || taken.dropped;
      budget = maxBytes - bytesOf(snapshot);
      if (budget <= 0) {
        // Whatever comes next is dropped entirely, and that is data loss even
        // though this field fitted exactly.
        const skipped = fields.slice(position + 1);
        const hasMore = skipped.some((rest) => {
          const value = metadata[rest];
          return Array.isArray(value) && value.length > 0;
        });
        if (hasMore) snapshot.truncated = true;
        break;
      }
    }

    // Last resort: if the ceiling is still exceeded, drop items from the end
    // until it holds. Better a smaller cache than a stored snapshot over budget.
    for (const field of /** @type {const} */ (["resources", "prompts", "tools"])) {
      while (snapshot[field].length > 0 && bytesOf(snapshot) > maxBytes) {
        snapshot[field].pop();
        snapshot.truncated = true;
      }
    }
    if (bytesOf(snapshot) > maxBytes) {
      throw new RangeError("opencode-lazy-mcp: the snapshot does not fit the budget");
    }
    if (!parseSnapshot(snapshot)) {
      throw new TypeError("opencode-lazy-mcp: refusing to store a malformed snapshot");
    }

    await storage.set(`${KEY_PREFIX}${serverId}`, snapshot);
    return {
      stored: true,
      bytes: bytesOf(snapshot),
      truncated: snapshot.truncated,
      tools: snapshot.tools.length,
      prompts: snapshot.prompts.length,
      resources: snapshot.resources.length,
    };
  }

  /**
   * Read a snapshot only when the definition is the one it was taken from.
   *
   * @param {string} serverId
   * @param {unknown} definition
   * @returns {Promise<{ snapshot: CacheSnapshot | null, reason: "hit" | "missing" | "stale" }>}
   */
  async function readFresh(serverId, definition) {
    const snapshot = await read(serverId);
    if (!snapshot) return { snapshot: null, reason: "missing" };
    if (snapshot.definitionHash !== hashDefinition(definition)) {
      return { snapshot: null, reason: "stale" };
    }
    return { snapshot, reason: "hit" };
  }

  /**
   * @param {string} serverId
   */
  async function forget(serverId) {
    await storage.remove(`${KEY_PREFIX}${serverId}`);
  }

  /** @returns {Promise<string[]>} */
  async function list() {
    const { entries } = await storage.scan({ prefix: KEY_PREFIX });
    return entries
      .filter((entry) => typeof entry?.key === "string" && entry.key.startsWith(KEY_PREFIX))
      .map((entry) => entry.key.slice(KEY_PREFIX.length))
      .filter((id) => id.length > 0);
  }

  return { read, readFresh, write, forget, list };
}

export { VERSION, KEY_PREFIX, DEFAULT_MAX_BYTES, MAX_STRING };
