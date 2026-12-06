import type { Config } from "./config.js";

interface PullRequest {
  number: number;
  state: string;
  merged: boolean;
  mergeable: boolean | null;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { ref: string };
}

interface CombinedStatus {
  sha: string;
  state: string;
  total_count: number;
  statuses: { id: number; context: string; status: string; updated_at: string }[] | null;
}

export interface WorkflowRun {
  id: number;
  name: string;
  status: string; // running | success | failure | cancelled | ...
  conclusion?: string | null;
  head_sha?: string;
  head_branch?: string;
  html_url?: string;
}

export class ForgejoClient {
  constructor(private readonly cfg: Config) {}

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${this.cfg.forgejoUrl}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `token ${this.cfg.forgejoToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Forgejo ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    const ct = res.headers.get("content-type") ?? "";
    return (ct.includes("json") ? await res.json() : (await res.text())) as T;
  }

  createRepo(name: string, description = "", isPrivate = false) {
    return this.req("POST", "/user/repos", { name, description, private: isPrivate, auto_init: false });
  }

  listRepos(limit = 30) {
    return this.req("GET", `/user/repos?limit=${limit}`);
  }

  async listRuns(repo: string, limit = 10): Promise<WorkflowRun[]> {
    const d = (await this.req("GET", `/repos/${repo}/actions/tasks?limit=${limit}`)) as {
      workflow_runs?: WorkflowRun[];
    };
    return d.workflow_runs ?? [];
  }

  async latestRunForBranch(repo: string, branch: string): Promise<WorkflowRun | null> {
    const runs = await this.listRuns(repo, 20);
    return runs.find((r) => r.head_branch === branch) ?? runs[0] ?? null;
  }

  /**
   * Commit statuses are the durable run-outcome signal on Forgejo 11:
   * /actions/tasks entries vanish after completion, but statuses persist.
   * One entry per context per run — the latest entry per context wins.
   */
  async commitStatuses(repo: string, sha: string): Promise<Map<string, string>> {
    const list = (await this.req("GET", `/repos/${repo}/statuses/${sha}`)) as {
      context?: string;
      status?: string;
      created_at?: string;
    }[];
    // API returns newest first; first occurrence per context is the latest.
    const latest = new Map<string, string>();
    for (const s of list) {
      if (s.context && !latest.has(s.context)) {
        latest.set(s.context, String(s.status ?? "pending").toLowerCase());
      }
    }
    return latest;
  }

  openPr(repo: string, head: string, base: string, title: string, body = "") {
    return this.req("POST", `/repos/${repo}/pulls`, { head, base, title, body });
  }

  getPr(repo: string, index: number) {
    return this.req<PullRequest>("GET", `/repos/${repo}/pulls/${index}`);
  }

  async getCommitChecks(repo: string, sha: string) {
    const latest = new Map<string, NonNullable<CombinedStatus["statuses"]>[number]>();
    const ids = new Set<number>();
    const path = `/repos/${repo}/commits/${sha}/status`;
    let received = 0;
    let expected: number | undefined;
    let providerState = "";
    for (let page = 1; ; page++) {
      if (page > 100) throw new Error("Forgejo check pagination exceeded 100 pages");
      const res = await this.request("GET", `${path}?page=${page}&limit=50`);
      const data: CombinedStatus = await res.json();
      const rows = data.statuses;
      if (data.total_count === 0 && (rows === null || (Array.isArray(rows) && !rows.length))) {
        if (expected !== undefined && received < expected) throw new Error("Forgejo check count changed during pagination");
        if (!received) {
          // Forgejo returns the same empty DTO for a missing SHA and a commit with no CI.
          const commit = await this.req<{ sha: string }>("GET", `/repos/${repo}/git/commits/${sha}?stat=false&files=false&verification=false`);
          if (commit.sha?.toLowerCase() !== sha.toLowerCase()) throw new Error("Forgejo did not confirm this commit");
        }
        break;
      }
      if (data.sha?.toLowerCase() !== sha.toLowerCase() || !Array.isArray(rows) || !rows.length
          || typeof data.state !== "string") throw new Error("Invalid Forgejo combined status");
      const total = res.headers.get("x-total-count");
      if (total !== null) {
        if (!/^\d+$/.test(total) || !Number.isSafeInteger(Number(total))) throw new Error("Invalid Forgejo check count");
        if (expected !== undefined && expected !== Number(total)) throw new Error("Forgejo check count changed during pagination");
        expected = Number(total);
      }
      if (page === 1) providerState = data.state;
      else providerState = "";
      for (const row of rows) {
        if (!row.context || !row.status || !Number.isSafeInteger(row.id)) throw new Error("Invalid Forgejo check context");
        if (ids.has(row.id)) throw new Error("Forgejo repeated a check during pagination");
        ids.add(row.id);
        const previous = latest.get(row.context);
        if (!previous || previous.id < row.id) latest.set(row.context, row);
      }
      received += rows.length;
      if (expected !== undefined && received > expected) throw new Error("Forgejo check count changed during pagination");
      if (received === expected) break;
    }
    const checks = Array.from(latest.values(), ({ context, status, updated_at }) => ({ context, status, updated_at }));
    const states = new Set(checks.map(check => check.status));
    const aggregate = ["error", "failure", "warning", "pending"].find(state => states.has(state))
      ?? (states.size === 1 && states.has("success") ? "success" : "unknown");
    return { repo, sha, state: checks.length ? providerState || aggregate : "unreported", total_count: checks.length, checks };
  }

  mergePr(repo: string, index: number, style: "merge" | "rebase" | "squash" = "merge") {
    return this.req("POST", `/repos/${repo}/pulls/${index}/merge`, { Do: style });
  }
}
