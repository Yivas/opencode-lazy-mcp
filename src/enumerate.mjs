// One-shot enumeration of a local MCP server.
//
// The host does not expose a stopped server's tools, so filling the cache means
// talking MCP once: start the process the user already configured, ask for its
// tools, prompts and resources, and shut it down. This is not a proxy: it never
// forwards a call the model makes.
//
// The command is started directly, without a shell. On Windows that means a
// `.cmd` shim such as `npx` is not supported here: point the configuration at the
// real executable. Running shims would mean building a command line for
// `cmd.exe`, and an argument containing a quote can break out of it.

import { spawn } from "node:child_process";

/** A server that has not answered by then is not worth waiting for. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Optional lists get less patience than the tools list. */
const OPTIONAL_TIMEOUT_MS = 2_000;

/** Cap on what a server may write to stdout, so a chatty one cannot eat memory. */
const DEFAULT_STDOUT_MAX_BYTES = 4 * 1024 * 1024;

/** A paginated list that never ends is a broken server, not a big one. */
const MAX_PAGES = 50;

/** Latest protocol revision this client knows; servers may answer an older one. */
const PROTOCOL_VERSION = "2025-06-18";

const PREFIX = "opencode-lazy-mcp:";

/**
 * @typedef {object} ServerDefinition
 * @property {string} command
 * @property {string[]} [args]
 * @property {string} [cwd]
 * @property {Record<string, string>} [environment]
 */

/**
 * @typedef {object} DiscoveredMetadata
 * @property {Array<Record<string, unknown>>} tools
 * @property {Array<Record<string, unknown>>} prompts
 * @property {Array<Record<string, unknown>>} resources
 * @property {string} instructions
 * @property {string | null} protocolVersion
 * @property {Record<string, unknown>} serverInfo
 */

/**
 * Ask a configured MCP server what it offers, then stop it.
 *
 * The command, arguments, directory and environment come from the user's
 * configuration; nothing here is built from model output.
 *
 * @param {object} options
 * @param {ServerDefinition} options.definition
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxBytes]
 * @returns {Promise<DiscoveredMetadata>}
 */
export function enumerateServer({
  definition,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_STDOUT_MAX_BYTES,
}) {
  if (!definition || typeof definition.command !== "string" || definition.command === "") {
    return Promise.reject(new TypeError(`${PREFIX} the server definition has no command`));
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(definition.command)) {
    return Promise.reject(
      new TypeError(`${PREFIX} ${definition.command} is a Windows shim; use the real executable`),
    );
  }
  const args = Array.isArray(definition.args) ? definition.args.map(String) : [];

  return new Promise((resolve, reject) => {
    /** @type {import("node:child_process").ChildProcess} */
    let child;
    try {
      child = spawn(definition.command, args, {
        cwd: definition.cwd,
        // The user's configuration decides what this server gets: its own
        // variables on top of the environment the host already runs in.
        env: { ...process.env, ...(definition.environment ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      reject(new Error(`${PREFIX} could not start ${definition.command}: ${detail}`));
      return;
    }

    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill();
      reject(new Error(`${PREFIX} could not open a pipe to ${definition.command}`));
      return;
    }
    const { stdin, stdout, stderr } = child;

    let settled = false;
    let buffer = "";
    let received = 0;
    let nextId = 1;
    let pending = "initialize";
    /** @type {Map<number, (message: Record<string, any>) => void>} */
    const waiting = new Map();
    /** @type {Set<NodeJS.Timeout>} */
    const timers = new Set();

    // A server that logs to stderr would otherwise fill the pipe and hang.
    stderr.resume();
    stdout.setEncoding("utf8");

    /**
     * @param {string} reason
     * @param {unknown} [cause]
     */
    const finish = (reason, cause) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      stopChild();
      const detail = cause instanceof Error ? `: ${cause.message.replace(`${PREFIX} `, "")}` : "";
      reject(
        new Error(`${PREFIX} ${reason}${detail}`, cause instanceof Error ? { cause } : undefined),
      );
    };

    function stopChild() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (!child.kill()) return;
      const escalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 500);
      escalation.unref?.();
    }

    // Every request carries its own timeout, which names the method that went
    // silent. There is no global budget: a slow but working server is not
    // punished with the time it already spent.

    child.on("error", (error) => finish(`could not start ${definition.command}`, error));
    child.on("exit", (code, signal) => {
      if (settled) return;
      const how = code === null ? `signal ${signal}` : `code ${code}`;
      finish(`${definition.command} exited with ${how} before answering ${pending}`);
    });

    stdout.on("data", (chunk) => {
      received += Buffer.byteLength(chunk, "utf8");
      if (received > maxBytes) {
        finish(`${definition.command} wrote more than ${maxBytes} bytes to stdout`);
        return;
      }
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line !== "") consume(line);
        index = buffer.indexOf("\n");
      }
    });

    /** @param {string} line */
    function consume(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return; // A server may log to stdout; only JSON-RPC matters.
      }
      if (!message || typeof message !== "object") return;
      const idIsOurs = typeof message.id === "number";
      const idIsTheirs = typeof message.id === "string";
      if (!idIsOurs && !idIsTheirs) return;

      // A request from the server (a ping, a sampling request) must not be read
      // as the answer to one of ours, even if the ids collide.
      if (typeof message.method === "string") {
        send(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "not supported by the enumerator" },
          })}\n`,
        );
        return;
      }

      if (!idIsOurs) return; // A string id belongs to the server, never to us.
      const resume = waiting.get(message.id);
      if (!resume) return; // A late or foreign id is not ours to use.
      waiting.delete(message.id);
      resume(message);
    }

    /** @param {string} text */
    function send(text) {
      if (settled || !stdin.writable) return;
      /** @type {(error?: Error | null) => void} */
      const onWrite = (error) => {
        if (error) finish(`could not write to ${definition.command}`, error);
      };
      stdin.write(text, onWrite);
    }

    /**
     * @param {string} method
     * @param {Record<string, unknown>} [params]
     * @param {number} [budgetMs]
     * @returns {Promise<Record<string, any>>}
     */
    function request(method, params = {}, budgetMs = timeoutMs) {
      const id = nextId++;
      pending = method;
      return new Promise((resume, fail) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          waiting.delete(id);
          fail(
            new Error(`${PREFIX} ${definition.command} did not answer ${method} in ${budgetMs} ms`),
          );
        }, budgetMs);
        timers.add(timer);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          timers.delete(timer);
          resume(message);
        });
        send(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      }).then((message) => {
        if (message.error) {
          throw new Error(
            `${PREFIX} ${method} failed: ${message.error.message ?? "unknown error"}`,
          );
        }
        return message.result ?? {};
      });
    }

    /**
     * Walk every page of a list. A failing prompts or resources list is
     * tolerated, because not every server implements them; a failing tools list
     * is not, because the cache exists for those tools.
     *
     * @param {string} method
     * @param {string} key
     * @param {boolean} required
     * @returns {Promise<Array<Record<string, unknown>>>}
     */
    async function listOf(method, key, required) {
      /** @type {Array<Record<string, unknown>>} */
      const collected = [];
      let cursor;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        let result;
        try {
          result = await request(
            method,
            cursor === undefined ? {} : { cursor },
            required ? timeoutMs : OPTIONAL_TIMEOUT_MS,
          );
        } catch (error) {
          if (required) throw error;
          return collected;
        }
        const value = result?.[key];
        if (!Array.isArray(value)) {
          if (!required) return collected;
          throw new Error(`${PREFIX} ${method} did not return a "${key}" array`);
        }
        for (const item of value) {
          if (item && typeof item === "object" && !Array.isArray(item)) collected.push(item);
        }
        if (typeof result.nextCursor !== "string" || result.nextCursor === "") return collected;
        cursor = result.nextCursor;
      }
      throw new Error(`${PREFIX} ${method} did not finish after ${MAX_PAGES} pages`);
    }

    (async () => {
      const initialized = await request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "opencode-lazy-mcp", version: "0.0.0" },
      });
      send(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

      const tools = await listOf("tools/list", "tools", true);
      const prompts = await listOf("prompts/list", "prompts", false);
      const resources = await listOf("resources/list", "resources", false);

      /** @type {DiscoveredMetadata} */
      const discovered = {
        tools,
        prompts,
        resources,
        instructions: typeof initialized.instructions === "string" ? initialized.instructions : "",
        protocolVersion:
          typeof initialized.protocolVersion === "string" ? initialized.protocolVersion : null,
        serverInfo:
          initialized.serverInfo && typeof initialized.serverInfo === "object"
            ? initialized.serverInfo
            : {},
      };

      if (settled) return;
      settled = true;
      stdin.end();
      // Give a server that shuts down on end-of-input a moment before signalling.
      setTimeout(stopChild, 250).unref?.();
      resolve(discovered);
    })().catch((error) => finish("enumeration failed", error));
  });
}
