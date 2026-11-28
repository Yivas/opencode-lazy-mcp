import assert from "node:assert/strict";
import test from "node:test";

import { storagePortFrom } from "../src/host.mjs";

function fullStorage() {
  return {
    async get() {},
    async set() {},
    async remove() {},
    async scan() {
      return { entries: [{ key: "a", value: 1 }] };
    },
  };
}

test("builds a port when the host exposes the four operations", async () => {
  const port = storagePortFrom(fullStorage());
  assert.deepEqual(await port.scan({ prefix: "a" }), { entries: [{ key: "a", value: 1 }] });
});

test("refuses a host without storage", () => {
  assert.throws(() => storagePortFrom(undefined), /did not expose ctx\.storage/);
  assert.throws(() => storagePortFrom(null), /did not expose ctx\.storage/);
});

test("names the operation that is missing", () => {
  const broken = { ...fullStorage(), scan: undefined };
  assert.throws(() => storagePortFrom(broken), /ctx\.storage\.scan is not available/);
});

test("a host that answers scan with junk fails loudly", async () => {
  const port = storagePortFrom({ ...fullStorage(), scan: async () => ({}) });
  await assert.rejects(() => port.scan({ prefix: "a" }), /scan returned an unexpected shape/);
});

test("the port forwards every operation with its arguments", async () => {
  /** @type {unknown[][]} */
  const calls = [];
  const storage = {
    /** @param {string} key */
    async get(key) {
      calls.push(["get", key]);
      return { v: 1 };
    },
    /** @param {string} key @param {unknown} value */
    async set(key, value) {
      calls.push(["set", key, value]);
    },
    /** @param {string} key */
    async remove(key) {
      calls.push(["remove", key]);
    },
    /** @param {{ prefix: string }} options */
    async scan(options) {
      calls.push(["scan", options]);
      return { entries: [] };
    },
  };

  const port = storagePortFrom(storage);
  assert.deepEqual(await port.get("k"), { v: 1 });
  await port.set("k", 2);
  await port.remove("k");
  await port.scan({ prefix: "p" });

  assert.deepEqual(calls, [
    ["get", "k"],
    ["set", "k", 2],
    ["remove", "k"],
    ["scan", { prefix: "p" }],
  ]);
});
