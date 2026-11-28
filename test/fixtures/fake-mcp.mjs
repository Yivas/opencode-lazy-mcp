// Minimal MCP server used by the enumeration tests. It answers over stdio and
// stays alive until its input closes. Modes let the tests exercise the ways a
// real server misbehaves.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const MODE = process.env.FAKE_MCP_MODE ?? "normal";
const PID_FILE = process.env.FAKE_MCP_PID_FILE;
if (PID_FILE) writeFileSync(PID_FILE, String(process.pid), "utf8");

if (MODE === "silent") {
  // Never answers: the client must time out and stop it.
  setInterval(() => {}, 1000);
} else if (MODE === "garbage") {
  process.stdout.write("not json at all\n{broken\n");
  process.exit(0);
} else {
  const send = (/** @type {unknown} */ message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };
  if (MODE === "noisy") {
    // More than a pipe holds: the client must drain stderr or the handshake
    // blocks forever.
    setInterval(() => process.stderr.write("x".repeat(4096)), 5).unref();
  }
  let initialized = false;
  let page = 0;

  createInterface({ input: process.stdin }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (message.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, prompts: {}, resources: {} },
          serverInfo: { name: "fake-mcp", version: "1.0.0" },
          instructions: "A fake server for tests.",
        },
      });
      return;
    }

    if (message.method === "notifications/initialized") {
      initialized = true;
      if (MODE === "foreign-id")
        send({ jsonrpc: "2.0", id: 999, result: { tools: [{ name: "ghost" }] } });
      return;
    }

    // Tools stay unanswered until the client announces itself, which is what
    // the protocol requires.
    if (message.method === "tools/list" && !initialized) return;

    if (message.method === "tools/list") {
      if (MODE === "empty-tools") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
        return;
      }
      if (MODE === "endless") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { tools: [{ name: "loop" }], nextCursor: "again" },
        });
        return;
      }
      if (MODE === "tools-error") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: "tools are down" },
        });
        return;
      }
      if (MODE === "paged") {
        page += 1;
        const result =
          page === 1
            ? { tools: [{ name: "first" }], nextCursor: "page-2" }
            : { tools: [{ name: "second" }] };
        send({ jsonrpc: "2.0", id: message.id, result });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            { name: "echo", description: "Returns its input", inputSchema: { type: "object" } },
            { name: "ping", description: "Always pong" },
            "not-an-object",
          ],
        },
      });
      return;
    }

    if (message.method === "prompts/list" && MODE === "silent-prompts") return;

    if (message.method === "prompts/list" && MODE === "empty-prompts") {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }

    if (message.method === "prompts/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { prompts: [{ name: "greet" }] } });
      return;
    }

    if (message.method === "resources/list") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no resources" } });
      return;
    }

    if (typeof message.id === "number") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown method" } });
    }
  });
}
