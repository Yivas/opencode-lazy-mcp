import assert from "node:assert/strict";
import test from "node:test";

import {
  createCache,
  definitionShape,
  hashDefinition,
  KEY_PREFIX,
  MAX_STRING,
  parseSnapshot,
  VERSION,
} from "../src/cache.mjs";

/** In-memory storage with the shape the host gives a plugin. */
function createMemoryStorage() {
  /** @type {Map<string, unknown>} */
  const items = new Map();
  return {
    /** @param {string} key */
    async get(key) {
      return items.get(key);
    },
    /** @param {string} key @param {unknown} value */
    async set(key, value) {
      items.set(key, JSON.parse(JSON.stringify(value)));
    },
    /** @param {string} key */
    async remove(key) {
      items.delete(key);
    },
    /** @param {{ prefix: string }} options */
    async scan({ prefix }) {
      return {
        entries: [...items.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      };
    },
    raw: items,
  };
}

const definition = { command: ["node", "server.mjs"], environment: { TOKEN: "secret" } };
const metadata = {
  tools: [{ name: "echo", description: "Returns its input" }],
  prompts: [],
  resources: [],
  instructions: "Synthetic server",
};

test("stores a snapshot and reads it back", async () => {
  const cache = createCache({ storage: createMemoryStorage() });
  const result = await cache.write({ serverId: "synthetic", definition, metadata });

  assert.equal(result.truncated, false);
  assert.equal(result.tools, 1);

  const snapshot = await cache.read("synthetic");
  assert.ok(snapshot);
  assert.equal(snapshot.serverId, "synthetic");
  assert.equal(snapshot.tools[0].name, "echo");
  assert.equal(snapshot.definitionHash, hashDefinition(definition));
  assert.equal(snapshot.version, VERSION);
  assert.equal(snapshot.truncated, false);
});

test("a changed definition makes the stored snapshot stale", async () => {
  const cache = createCache({ storage: createMemoryStorage() });
  await cache.write({ serverId: "synthetic", definition, metadata });

  assert.equal((await cache.readFresh("synthetic", definition)).reason, "hit");
  const changed = { ...definition, command: ["node", "other.mjs"] };
  const stale = await cache.readFresh("synthetic", changed);
  assert.equal(stale.reason, "stale");
  assert.equal(stale.snapshot, null);
});

test("the digest covers names but never environment values", () => {
  const withSecret = { command: ["node"], environment: { TOKEN: "hunter2" } };
  const otherSecret = { command: ["node"], environment: { TOKEN: "correct-horse" } };
  const extraName = { command: ["node"], environment: { TOKEN: "hunter2", OTHER: "x" } };

  assert.deepEqual(definitionShape(withSecret), {
    type: null,
    command: ["node"],
    cwd: null,
    url: null,
    environment: ["TOKEN"],
    headers: [],
  });
  assert.equal(hashDefinition(withSecret), hashDefinition(otherSecret));
  assert.notEqual(hashDefinition(withSecret), hashDefinition(extraName));
  assert.ok(!JSON.stringify(definitionShape(withSecret)).includes("hunter2"));
});

test("a missing server reports missing, not a failure", async () => {
  const cache = createCache({ storage: createMemoryStorage() });
  assert.deepEqual(await cache.readFresh("absent", definition), {
    snapshot: null,
    reason: "missing",
  });
});

test("a corrupted entry is ignored instead of thrown", async () => {
  const storage = createMemoryStorage();
  const cache = createCache({ storage });

  for (const broken of [
    "not an object",
    null,
    { ...validSnapshot(), version: 2 },
    { ...validSnapshot(), tools: "nope" },
    { ...validSnapshot(), prompts: [null] },
    { ...validSnapshot(), instructions: 3 },
    { ...validSnapshot(), truncated: undefined },
    { ...validSnapshot(), definitionHash: 5 },
  ]) {
    await storage.set(`${KEY_PREFIX}broken`, broken);
    assert.equal(await cache.read("broken"), null);
  }
  assert.equal(parseSnapshot(validSnapshot())?.serverId, "broken");
});

test("forget removes one server and list enumerates the rest", async () => {
  const cache = createCache({ storage: createMemoryStorage() });
  await cache.write({ serverId: "one", definition, metadata });
  await cache.write({ serverId: "two", definition, metadata });

  assert.deepEqual((await cache.list()).sort(), ["one", "two"]);
  await cache.forget("one");
  assert.deepEqual(await cache.list(), ["two"]);
  assert.equal(await cache.read("one"), null);
});

test("list ignores foreign and malformed keys", async () => {
  const storage = createMemoryStorage();
  const cache = createCache({ storage });
  await storage.set("other-plugin:key", { keep: true });
  await storage.set(`${KEY_PREFIX}`, { version: VERSION });
  await storage.set(`${KEY_PREFIX}real`, validSnapshot());
  await storage.set("opencode-lazy-mcp:v1:server:foreign", validSnapshot());

  const ids = await cache.list();
  assert.deepEqual(ids, ["real", "foreign"]);
});

test("an oversized capture keeps as many tools as fit and says so", async () => {
  const cache = createCache({ storage: createMemoryStorage(), maxBytes: 4096 });
  const many = {
    tools: Array.from({ length: 100 }, (_, index) => ({
      name: `tool-${index}`,
      description: "x".repeat(200),
    })),
    prompts: [],
    resources: [],
    instructions: "",
  };

  const result = await cache.write({ serverId: "big", definition, metadata: many });
  assert.equal(result.truncated, true);
  assert.ok(result.tools > 0, "a usable cache keeps some tools");
  assert.ok(result.tools < 100);
  assert.ok(result.bytes <= 4096, `stored ${result.bytes} bytes over a 4096 budget`);

  const snapshot = await cache.read("big");
  assert.ok(snapshot);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.tools.length, result.tools);
});

test("a capture that fits is not marked truncated", async () => {
  const cache = createCache({ storage: createMemoryStorage(), maxBytes: 100_000 });
  const result = await cache.write({ serverId: "small", definition, metadata });
  assert.equal(result.truncated, false);
});

test("long strings inside an item are clipped, not the whole item", async () => {
  const cache = createCache({ storage: createMemoryStorage(), maxBytes: 100_000 });
  const longText = "y".repeat(MAX_STRING * 3);
  await cache.write({
    serverId: "long",
    definition,
    metadata: { tools: [{ name: "verbose", description: longText }], instructions: longText },
  });

  const snapshot = await cache.read("long");
  assert.ok(snapshot);
  assert.equal(snapshot.tools.length, 1);
  assert.equal(/** @type {string} */ (snapshot.tools[0].description).length, MAX_STRING);
  assert.equal(snapshot.instructions.length, MAX_STRING);
});

test("a malformed metadata list is normalized, never stored as junk", async () => {
  const cache = createCache({ storage: createMemoryStorage() });
  const weird = /** @type {any} */ ({
    tools: { not: "an array" },
    prompts: [],
    resources: [],
    instructions: "",
  });
  const result = await cache.write({ serverId: "weird", definition, metadata: weird });
  assert.equal(result.tools, 0);
  const snapshot = await cache.read("weird");
  assert.ok(snapshot, "what was stored must be readable");
});

test("capturedAt comes from the injected clock", async () => {
  const fixed = new Date("2026-01-02T03:04:05.000Z");
  const cache = createCache({ storage: createMemoryStorage(), now: () => fixed });
  await cache.write({ serverId: "clock", definition, metadata });
  const snapshot = await cache.read("clock");
  assert.equal(snapshot?.capturedAt, fixed.toISOString());
});

/** @returns {Record<string, unknown>} */
function validSnapshot() {
  return {
    version: VERSION,
    serverId: "broken",
    definitionHash: hashDefinition(definition),
    capturedAt: "2026-01-01T00:00:00.000Z",
    tools: [],
    prompts: [],
    resources: [],
    instructions: "",
    truncated: false,
  };
}

test("header values stay out of the digest, header names do not", () => {
  const one = { url: "https://example.test/mcp", headers: { Authorization: "Bearer one" } };
  const two = { url: "https://example.test/mcp", headers: { Authorization: "Bearer two" } };
  const renamed = { url: "https://example.test/mcp", headers: { "X-Token": "Bearer one" } };

  assert.equal(hashDefinition(one), hashDefinition(two));
  assert.notEqual(hashDefinition(one), hashDefinition(renamed));
});

test("environment given as a list contributes its variable names", () => {
  const left = { command: ["node"], environment: ["TOKEN=aaa"] };
  const other = { command: ["node"], environment: ["OTHER=aaa"] };
  assert.deepEqual(definitionShape(left).environment, ["TOKEN"]);
  assert.notEqual(hashDefinition(left), hashDefinition(other));
});

test("the stored snapshot never exceeds the configured budget", async () => {
  for (const maxBytes of [400, 500, 1000, 2048]) {
    const cache = createCache({ storage: createMemoryStorage(), maxBytes });
    const result = await cache.write({
      serverId: "tight",
      definition,
      metadata: {
        tools: [{ name: "one", description: "z".repeat(300) }],
        prompts: [],
        resources: [],
        instructions: "y".repeat(300),
      },
    });
    assert.ok(result.bytes <= maxBytes, `${result.bytes} bytes over a ${maxBytes} budget`);
  }
});

test("tools are kept before prompts and resources when the budget runs out", async () => {
  const cache = createCache({ storage: createMemoryStorage(), maxBytes: 900 });
  const result = await cache.write({
    serverId: "mixed",
    definition,
    metadata: {
      tools: [{ name: "t", description: "t".repeat(100) }],
      prompts: [{ name: "p", description: "p".repeat(100) }],
      resources: [{ uri: "r", description: "r".repeat(400) }],
      instructions: "",
    },
  });

  assert.equal(result.tools, 1);
  assert.equal(result.truncated, true);
  const snapshot = await cache.read("mixed");
  assert.equal(snapshot?.tools.length, 1);
  assert.equal(snapshot?.resources.length, 0);
});

test("skipping malformed items counts as data loss", async () => {
  const cache = createCache({ storage: createMemoryStorage(), maxBytes: 100_000 });
  const metadata = /** @type {any} */ ({ tools: [null, "x", [], 7], prompts: [], resources: [] });
  const result = await cache.write({ serverId: "junk", definition, metadata });

  assert.equal(result.tools, 0);
  assert.equal(result.truncated, true);
  const snapshot = await cache.read("junk");
  assert.deepEqual(snapshot?.tools, []);
  assert.deepEqual(snapshot?.prompts, []);
  assert.deepEqual(snapshot?.resources, []);
});

test("write refuses a server id it could never read back", async () => {
  const cache = createCache({ storage: createMemoryStorage() });
  const bad = /** @type {any} */ ({ serverId: 7, definition, metadata });
  await assert.rejects(() => cache.write(bad), /refusing to store a malformed snapshot/);
});

test("list tolerates a host that returns junk entries", async () => {
  const entries = [
    null,
    {},
    { key: 5 },
    { key: null },
    { key: `${KEY_PREFIX}ok` },
    { key: KEY_PREFIX },
  ];
  const storage = {
    async get() {},
    async set() {},
    async remove() {},
    async scan() {
      return { entries };
    },
  };
  const cache = createCache({ storage: /** @type {any} */ (storage) });
  assert.deepEqual(await cache.list(), ["ok"]);
});

test("a capture that fits keeps every item", async () => {
  const cache = createCache({ storage: createMemoryStorage(), maxBytes: 100_000 });
  const result = await cache.write({
    serverId: "full",
    definition,
    metadata: {
      tools: [{ name: "one" }, { name: "two" }],
      prompts: [{ name: "p" }],
      resources: [{ uri: "r" }],
      instructions: "brief",
    },
  });
  assert.equal(result.truncated, false);
  assert.equal(result.tools, 2);
  assert.equal(result.prompts, 1);
  assert.equal(result.resources, 1);
});
