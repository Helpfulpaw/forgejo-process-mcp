import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("read-only MCP serves the PR head and paginated commit contexts", async (t) => {
  const sha = "a".repeat(40);
  const empty = "b".repeat(40);
  const missing = "c".repeat(40);
  const mismatch = "d".repeat(40);
  const requests = [];
  const pr = { number: 7, state: "open", merged: false, mergeable: null,
    head: { ref: "feature", sha, repo: { full_name: "fork/project" } }, base: { ref: "main" } };
  const http = createServer((req, res) => {
    requests.push([req.method, req.url]);
    const url = new URL(req.url, "http://localhost");
    const prefix = "/api/v1/repos/owner/project";
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === prefix + "/pulls/7") return res.end(JSON.stringify(pr));
    if ([empty, missing].some(id => url.pathname === prefix + "/commits/" + id + "/status"))
      return res.end(JSON.stringify({ sha: "", state: "", total_count: 0, statuses: null }));
    if (url.pathname === prefix + "/git/commits/" + empty) return res.end(JSON.stringify({ sha: empty }));
    if (url.pathname === prefix + "/commits/" + mismatch + "/status")
      return res.end(JSON.stringify({ sha, state: "success", total_count: 1, statuses: [{}] }));
    if (url.pathname === prefix + "/commits/" + sha + "/status") {
      const page = Number(url.searchParams.get("page"));
      // Forgejo caps each page. Its body state/count describe only that page.
      res.setHeader("X-Total-Count", "21");
      const state = page === 1 ? "success" : "failure";
      const statuses = Array.from({ length: page === 1 ? 20 : 1 }, (_, i) => ({
        id: (page - 1) * 20 + i + 1, context: "check-" + ((page - 1) * 20 + i), status: state, updated_at: "2026-12-01T00:00:00Z",
      }));
      return res.end(JSON.stringify({ sha, state, total_count: statuses.length, statuses }));
    }
    res.writeHead(404).end("{}");
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => http.close());
  const client = new Client({ name: "status-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../dist/status-server.js", import.meta.url))],
    env: { FORGEJO_URL: "http://127.0.0.1:" + http.address().port, FORGEJO_TOKEN: "fixture" },
  }));
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  const read = async (name, args) => {
    const r = await call(name, args);
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["commit_status", "pr_status"]);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  const args = { repo: "owner/project", index: 7 };
  assert.deepEqual(await read("pr_status", args), pr);
  const result = await read("pr_status", { ...args, include_checks: true });
  assert.equal(result.head.sha, sha);
  assert.equal(result.ci.state, "failure");
  assert.equal(result.ci.checks.length, 21);
  assert.equal(result.ci.checks.at(-1).context, "check-20");
  assert.deepEqual(await read("commit_status", { repo: args.repo, sha }), result.ci);
  assert.equal((await read("commit_status", { repo: args.repo, sha: empty })).state, "unreported");
  assert.equal((await call("commit_status", { repo: args.repo, sha: missing })).isError, true);
  assert.equal((await call("commit_status", { repo: args.repo, sha: mismatch })).isError, true);
  const count = requests.length;
  assert.equal((await call("commit_status", { repo: "../project", sha })).isError, true);
  assert.equal((await call("commit_status", { repo: args.repo, sha: "main" })).isError, true);
  assert.equal(requests.length, count);
  assert.ok(requests.every(([method]) => method === "GET"));
  assert.equal((await call("pr_status", { ...args, index: 8 })).isError, true);
});
