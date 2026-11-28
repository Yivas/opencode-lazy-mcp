import assert from "node:assert/strict";
import test from "node:test";

import {
  createCache,
  definitionShape,
  hashDefinition,
  KEY_PREFIX,
  MAX_STRING,
} from "../src/cache.mjs";

/** Storage double that keeps values as JSON, like the host does. */
function memoryStorage(overrides = {}) {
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
    ...overrides,
  };
}

const definition = { command: ["node", "server.mjs"] };

test("cutting a long string is reported as truncation", async () => {
  const cache = createCache({ storage: memoryStorage(), maxBytes: 100_000 });
  const long = "d".repeat(MAX_STRING * 3);
  const result = await cache.write({
    serverId: "long",
    definition,
    metadata: { tools: [{ name: "t", description: long }], instructions: long },
  });

  assert.equal(result.truncated, true);
  const snapshot = await cache.read("long");
  assert.ok(snapshot);
  assert.equal(/** @type {string} */ (snapshot.tools[0].description).length, MAX_STRING);
  assert.equal(snapshot.instructions.length, MAX_STRING);
});

test("the stored value, not the reported number, respects the budget", async () => {
  for (const maxBytes of [400, 500, 1000, 2048]) {
    const storage = memoryStorage();
    const cache = createCache({ storage, maxBytes });
    await cache.write({
      serverId: "tight",
      definition,
      metadata: {
        tools: [{ name: "one", description: "z".repeat(300) }],
        instructions: "é".repeat(150),
      },
    });

    const stored = storage.raw.get(`${KEY_PREFIX}tight`);
    const size = Buffer.byteLength(JSON.stringify(stored), "utf8");
    assert.ok(size <= maxBytes, `${size} stored bytes over a ${maxBytes} budget`);
  }
});

test("a budget smaller than the envelope is refused", async () => {
  const cache = createCache({ storage: memoryStorage(), maxBytes: 50 });
  await assert.rejects(
    () => cache.write({ serverId: "tiny", definition, metadata: { tools: [] } }),
    /budget cannot hold its own envelope/,
  );
});

test("header and environment entries written as objects keep only their name", () => {
  const environment = [{ name: "TOKEN", value: "hunter2" }];
  const headers = [{ name: "Authorization", value: "Bearer alpha" }];
  const shape = definitionShape({ command: ["node"], environment, headers });

  assert.deepEqual(shape.environment, ["TOKEN"]);
  assert.deepEqual(shape.headers, ["Authorization"]);
  assert.ok(!JSON.stringify(shape).includes("hunter2"));
  assert.ok(!JSON.stringify(shape).includes("Bearer alpha"));

  const nameless = definitionShape({ command: ["node"], headers: [{ value: "Bearer beta" }] });
  assert.deepEqual(nameless.headers, []);
});

test("the separator does not matter: any shape keeps only the name", () => {
  assert.deepEqual(definitionShape({ headers: ["Authorization=secretA"] }).headers, [
    "Authorization",
  ]);
  assert.deepEqual(definitionShape({ environment: ["TOKEN:hunter2"] }).environment, ["TOKEN"]);

  const equalsForm = { url: "u", headers: ["Authorization=secretA"] };
  const otherSecret = { url: "u", headers: ["Authorization=secretB"] };
  assert.equal(hashDefinition(equalsForm), hashDefinition(otherSecret));
});

test("entries with surrounding spaces and empty ones keep just the name", () => {
  assert.deepEqual(definitionShape({ environment: [" NAME=value"] }).environment, ["NAME"]);
  assert.deepEqual(definitionShape({ headers: ["  X-Token : v"] }).headers, ["X-Token"]);
  assert.deepEqual(definitionShape({ environment: ["B=1", null, undefined] }).environment, ["B"]);
});

test("a header written without a separator keeps only its first token", () => {
  const one = { url: "https://x.test/mcp", headers: ["Authorization Bearer alpha"] };
  const two = { url: "https://x.test/mcp", headers: ["Authorization Bearer beta"] };

  assert.equal(hashDefinition(one), hashDefinition(two));
  assert.deepEqual(definitionShape(one).headers, ["Authorization"]);
});

test("header lists keep names only, whether written with a colon or a value", () => {
  const colonForm = { url: "https://x.test/mcp", headers: ["Authorization: Bearer alpha"] };
  const otherSecret = { url: "https://x.test/mcp", headers: ["Authorization: Bearer beta"] };
  const otherName = { url: "https://x.test/mcp", headers: ["X-Token: Bearer alpha"] };

  assert.equal(hashDefinition(colonForm), hashDefinition(otherSecret));
  assert.notEqual(hashDefinition(colonForm), hashDefinition(otherName));
});

test("a schema with a __proto__ key survives instead of vanishing", async () => {
  const cache = createCache({ storage: memoryStorage(), maxBytes: 100_000 });
  const schema = JSON.parse('{"properties":{"__proto__":{"type":"string"}}}');
  await cache.write({
    serverId: "proto",
    definition,
    metadata: { tools: [{ name: "t", inputSchema: schema }], instructions: "" },
  });

  const snapshot = await cache.read("proto");
  assert.ok(snapshot);
  const stored = JSON.stringify(snapshot.tools[0]);
  assert.ok(stored.includes("__proto__"), "the key must still be there");
  assert.equal(/** @type {any} */ ({}).type, undefined, "the prototype must stay clean");
});

test("foreign keys are dropped even when they are longer than the prefix", async () => {
  const entries = [
    { key: `${KEY_PREFIX}mine`, value: {} },
    { key: "other-plugin:una-clave-bastante-mas-larga-que-el-prefijo", value: {} },
    { key: `${KEY_PREFIX}`, value: {} },
  ];
  const cache = createCache({
    storage: memoryStorage({
      async scan() {
        return { entries };
      },
    }),
  });

  assert.deepEqual(await cache.list(), ["mine"]);
});

test("long instructions alone are reported as truncated", async () => {
  const cache = createCache({ storage: memoryStorage(), maxBytes: 100_000 });
  const long = "i".repeat(MAX_STRING + 2000);
  const result = await cache.write({
    serverId: "long-instructions",
    definition,
    metadata: { tools: [], prompts: [], resources: [], instructions: long },
  });

  assert.equal(result.truncated, true);
  const snapshot = await cache.read("long-instructions");
  assert.ok(snapshot);
  assert.ok(snapshot.instructions.length <= MAX_STRING);
});

test("truncated is true exactly when something was lost", async () => {
  // 257 is the only budget here that fills exactly with a tool and a prompt and
  // loses nothing, so it is the case that proves the flag is not set on a tight
  // but complete capture. 242 keeps a prompt and loses the tool.
  for (const maxBytes of [242, 245, 257, 300, 400, 600]) {
    const cache = createCache({ storage: memoryStorage(), maxBytes });
    const result = await cache.write({
      serverId: "exact",
      definition,
      metadata: { tools: [{ name: "one" }], prompts: [{ name: "p" }], instructions: "" },
    });

    const lost = result.tools < 1 || result.prompts < 1;
    assert.equal(
      result.truncated,
      lost,
      `budget ${maxBytes}: lost=${lost} truncated=${result.truncated}`,
    );
  }
});

test("an empty server id is refused instead of stored unreachable", async () => {
  const cache = createCache({ storage: memoryStorage() });
  await assert.rejects(
    () => cache.write({ serverId: "", definition, metadata: { tools: [] } }),
    /serverId must be a non-empty string/,
  );
});

test("write without metadata fails with a plugin error", async () => {
  const cache = createCache({ storage: memoryStorage() });
  const bad = /** @type {any} */ ({ serverId: "x", definition });
  await assert.rejects(() => cache.write(bad), /metadata must be an object/);
});

test("under pressure, tools and prompts are kept before resources", async () => {
  const cache = createCache({ storage: memoryStorage(), maxBytes: 900 });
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
  assert.equal(result.prompts, 1);
  assert.equal(result.resources, 0);
  assert.equal(result.truncated, true);
});
