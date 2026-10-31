"use strict";
/*
 * A dependency-free MCP server (stdio, newline-delimited JSON-RPC 2.0).
 * stdout carries protocol messages only; diagnostics go to stderr.
 */

const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function serve({ name, version, instructions, tools }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  let queue = Promise.resolve(); // serialize tool calls: one browser, one cursor
  let buf = "";

  const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });

  async function handle(msg) {
    const { id, method, params = {} } = msg;
    const isRequest = id !== undefined && id !== null;
    switch (method) {
      case "initialize": {
        const asked = params.protocolVersion;
        return reply(id, {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
          instructions,
        });
      }
      case "ping":
        return isRequest && reply(id, {});
      case "tools/list":
        return reply(id, {
          tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
        });
      case "tools/call": {
        const tool = byName.get(params.name);
        if (!tool) return fail(id, -32602, `unknown tool: ${params.name}`);
        const run = queue.then(async () => {
          try {
            const out = await tool.handler(params.arguments || {});
            const content = [{ type: "text", text: out.text || "ok" }];
            if (out.image) content.push({ type: "image", data: out.image.data, mimeType: out.image.mimeType });
            reply(id, { content });
          } catch (e) {
            reply(id, { content: [{ type: "text", text: `error: ${e.message}` }], isError: true });
          }
        });
        queue = run.catch(() => {});
        return run;
      }
      default:
        if (isRequest && method && !method.startsWith("notifications/")) fail(id, -32601, `method not found: ${method}`);
    }
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { fail(null, -32700, "parse error"); continue; }
      for (const m of Array.isArray(msg) ? msg : [msg]) {
        Promise.resolve(handle(m)).catch((e) => process.stderr.write(`mcp: ${e.stack || e}\n`));
      }
    }
  });
  process.stdin.on("end", () => queue.finally(() => process.exit(0)));
}

module.exports = { serve };
