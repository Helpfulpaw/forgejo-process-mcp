#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { ForgejoClient } from "./forgejo.js";
import { registerStatusTools } from "./status-tools.js";

const server = new McpServer({ name: "forgejo-process-mcp", version: "0.1.0" }, {
  instructions: "For Forgejo PR and CI reads use pr_status with include_checks=true, or commit_status for a full commit SHA.",
});
registerStatusTools(server, new ForgejoClient(loadConfig()));
await server.connect(new StdioServerTransport());
