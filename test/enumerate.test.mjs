import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { enumerateServer } from "../src/enumerate.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-mcp.mjs", import.meta.url));

/** @param {Record<string, string>} [environment] */
function fakeServer(environment = {}) {
  return { command: process.execPath, args: [FAKE], environment };
}

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but cannot be signalled by us.
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

test("collects tools, prompts and instructions from a real handshake", async () => {
  const found = await enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "normal" }) });

  assert.deepEqual(
    found.tools.map((tool) => tool.name),
    ["echo", "ping"],
    "a malformed entry is dropped, not cached",
  );
  assert.deepEqual(
    found.prompts.map((prompt) => prompt.name),
    ["greet"],
  );
  assert.deepEqual(found.resources, [], "an error in one list must not fail the enumeration");
  assert.equal(found.instructions, "A fake server for tests.");
  assert.equal(found.protocolVersion, "2024-11-05", "the server's answer, not our constant");
  assert.equal(found.serverInfo.name, "fake-mcp");
});

test("follows nextCursor until the list ends", async () => {
  const found = await enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "paged" }) });
  assert.deepEqual(
    found.tools.map((tool) => tool.name),
    ["first", "second"],
  );
});

test("ignores a response whose id nobody asked for", async () => {
  const found = await enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "foreign-id" }) });
  assert.deepEqual(
    found.tools.map((tool) => tool.name),
    ["echo", "ping"],
    "the ghost tool must not appear",
  );
});

test("a failing tools list fails the enumeration instead of caching emptiness", async () => {
  await assert.rejects(
    () => enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "tools-error" }) }),
    /opencode-lazy-mcp: .*tools\/list failed: tools are down/,
  );
});

test("a server that never answers is stopped, named and reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lazy-mcp-"));
  const pidFile = join(dir, "pid");
  try {
    await assert.rejects(
      () =>
        enumerateServer({
          definition: fakeServer({ FAKE_MCP_MODE: "silent", FAKE_MCP_PID_FILE: pidFile }),
          timeoutMs: 700,
        }),
      /opencode-lazy-mcp: .*did not answer initialize in 700 ms/,
    );
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(isAlive(pid), false, "the server must not survive the timeout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server that only writes garbage is reported, not trusted", async () => {
  await assert.rejects(
    () =>
      enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "garbage" }), timeoutMs: 3000 }),
    /opencode-lazy-mcp: .*exited with code 0 before answering initialize/,
  );
});

test("a command that does not exist fails with a clear error", async () => {
  await assert.rejects(
    () =>
      enumerateServer({
        definition: { command: "definitely-not-a-real-command-xyz" },
        timeoutMs: 2000,
      }),
    /opencode-lazy-mcp: could not start definitely-not-a-real-command-xyz/,
  );
});

test("a spawn that throws synchronously is reported with the prefix", async () => {
  // A non-string cwd makes spawn throw before any process exists.
  const broken = /** @type {any} */ ({ command: process.execPath, cwd: 42 });
  const started = Date.now();
  await assert.rejects(
    () => enumerateServer({ definition: broken }),
    /opencode-lazy-mcp: could not start .*: /,
  );
  assert.ok(Date.now() - started < 2000, "a synchronous failure must not wait for a timeout");
});

test("a definition without a command is refused before starting anything", async () => {
  await assert.rejects(
    () => enumerateServer({ definition: /** @type {any} */ ({ args: [] }) }),
    /opencode-lazy-mcp: the server definition has no command/,
  );
});

test("a server that floods stdout is cut off", async () => {
  const chatty = {
    command: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(100000)); setInterval(()=>{},1000)"],
  };
  await assert.rejects(
    () => enumerateServer({ definition: chatty, timeoutMs: 2000, maxBytes: 1000 }),
    /opencode-lazy-mcp: .*wrote more than 1000 bytes/,
  );
});

test("a server that floods stderr does not block the handshake", async () => {
  const found = await enumerateServer({
    definition: fakeServer({ FAKE_MCP_MODE: "noisy" }),
    timeoutMs: 5000,
  });
  assert.deepEqual(
    found.tools.map((tool) => tool.name),
    ["echo", "ping"],
  );
});

test("a silent optional list does not throw away a valid tools list", async () => {
  const found = await enumerateServer({
    definition: fakeServer({ FAKE_MCP_MODE: "silent-prompts" }),
    timeoutMs: 6000,
  });
  assert.deepEqual(
    found.tools.map((tool) => tool.name),
    ["echo", "ping"],
  );
  assert.deepEqual(found.prompts, [], "the optional list is dropped, not the enumeration");
});

test("a tools list without a tools array fails with its own message", async () => {
  await assert.rejects(
    () => enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "empty-tools" }) }),
    /tools\/list did not return a "tools" array/,
  );
});

test("an optional list without its array is tolerated", async () => {
  const found = await enumerateServer({
    definition: fakeServer({ FAKE_MCP_MODE: "empty-prompts" }),
  });
  assert.deepEqual(
    found.tools.map((tool) => tool.name),
    ["echo", "ping"],
  );
  assert.deepEqual(found.prompts, []);
});

test("a server that never stops paginating is refused", async () => {
  await assert.rejects(
    () => enumerateServer({ definition: fakeServer({ FAKE_MCP_MODE: "endless" }) }),
    /tools\/list did not finish after 50 pages/,
  );
});

test(
  "a Windows shim is refused before it can be started",
  { skip: process.platform !== "win32" },
  async () => {
    await assert.rejects(
      () => enumerateServer({ definition: { command: "npx.cmd", args: ["--version"] } }),
      /is a Windows shim; use the real executable/,
    );
  },
);
