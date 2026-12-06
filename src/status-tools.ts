import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ForgejoClient } from "./forgejo.js";

const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/)
  .refine(value => value.split("/").every(part => part !== "." && part !== ".."))
  .describe("Forgejo owner/name");
const sha = z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/).describe("Full commit SHA");
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

export function registerStatusTools(server: McpServer, api: ForgejoClient) {
  server.registerTool("pr_status", {
    description: "Read a Forgejo PR. Set include_checks=true for compact PR state, head SHA and CI contexts in the PR repository.",
    inputSchema: { repo, index: z.number().int().positive(), include_checks: z.boolean().optional() },
    annotations: readOnly,
  }, async ({ repo, index, include_checks }) => {
    const pr = await api.getPr(repo, index);
    if (!include_checks) return json(pr);
    const head = sha.parse(pr.head.sha);
    return json({
      repo, number: pr.number, state: pr.state, merged: pr.merged, mergeable: pr.mergeable,
      base: pr.base.ref, head: { ref: pr.head.ref, sha: head, repo: pr.head.repo?.full_name ?? null },
      ci: await api.getCommitChecks(repo, head),
    });
  });
  server.registerTool("commit_status", {
    description: "Read combined CI state and latest per-context checks across all pages for one exact Forgejo commit. An existing commit without checks returns unreported.",
    inputSchema: { repo, sha },
    annotations: readOnly,
  }, async ({ repo, sha }) => json(await api.getCommitChecks(repo, sha)));
}
