import {
  AskScore,
  LogEntry,
  PlanEntry,
  UnitDecision,
  type ActivityEntry,
  type ActivityItem,
  type LabelDecision,
  type PreviewGroup,
} from "@sargunv/rubberstamp-core";
import * as v from "valibot";

/** SQLite's datetime('now') is UTC without a zone; make it ISO 8601. */
function sqliteTime(value: string): string {
  return `${value.replace(" ", "T")}Z`;
}

/** A label_runs row, as the decision log shows it. */
const RunRow = v.pipe(
  v.object({
    number: v.number(),
    title: v.string(),
    type: v.picklist(["issue", "pull request"]),
    model: v.string(),
    decisions: v.string(),
    added: v.string(),
    groups: v.string(),
    input_tokens: v.number(),
    created_at: v.string(),
  }),
  v.transform((row) => ({
    number: row.number,
    title: row.title,
    type: row.type,
    model: row.model,
    decisions: JSON.parse(row.decisions),
    added: JSON.parse(row.added),
    groups: JSON.parse(row.groups),
    inputTokens: row.input_tokens,
    createdAt: sqliteTime(row.created_at),
  })),
  LogEntry,
);

/** A ci_plans row, as the CI tab shows it. */
const PlanRow = v.pipe(
  v.object({
    number: v.number(),
    title: v.string(),
    head_sha: v.string(),
    model: v.nullable(v.string()),
    decisions: v.string(),
    asks: v.string(),
    input_tokens: v.number(),
    created_at: v.string(),
  }),
  v.transform((row) => ({
    number: row.number,
    title: row.title,
    head: row.head_sha,
    model: row.model,
    decisions: JSON.parse(row.decisions),
    asks: JSON.parse(row.asks),
    inputTokens: row.input_tokens,
    createdAt: sqliteTime(row.created_at),
  })),
  PlanEntry,
);

/** A unit_passes row, as lastPasses reads it. */
const PassRow = v.object({
  unit: v.string(),
  head_sha: v.string(),
  base_sha: v.string(),
  passed_at: v.string(),
});

/** One of recentActivity's rows: an item, and its run and plan if it has them. */
function activityItem(row: Record<string, unknown>): ActivityItem {
  // The run's and plan's columns are prefixed, so each parses as its own row.
  const part = (prefix: string): Record<string, unknown> => ({
    number: row["number"],
    ...Object.fromEntries(
      Object.entries(row)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key.slice(prefix.length), value]),
    ),
  });
  const run = part("run_");
  const plan = part("plan_");
  const labels = run["created_at"] == null ? undefined : v.parse(RunRow, run);
  const latest =
    plan["created_at"] == null ? undefined : v.parse(PlanRow, plan);
  // Titles change, so the item takes the one from Rubberstamp's latest action.
  const newest =
    latest && (!labels || latest.createdAt >= labels.createdAt)
      ? latest
      : labels;
  if (!newest) throw new Error("An activity row has neither a run nor a plan");
  return {
    number: newest.number,
    type: labels?.type ?? "pull request",
    title: newest.title,
    at: newest.createdAt,
    ...(labels ? { labels } : {}),
    ...(latest ? { plan: latest } : {}),
  };
}

/** Work a job reserves before spending on it. */
export type Claim = {
  kind: "label" | "plan" | "request";
  repoId: number;
  number: number;
  key: string;
};

/**
 * How long a claim holds. Jev answers in about a second, so even a long patch
 * with retries finishes well within it, and a job that died holding a claim
 * frees it soon. A job that outlives it risks only a duplicate request.
 */
export const CLAIM_MINUTES = 2;

/** What spent Jev usage, within the same allowance. */
export type UsageKind = "labels" | "ci";

/** What a plan is for: one head and base of a pull request, under one config. */
export type PlanKey = {
  repoId: number;
  number: number;
  head: string;
  baseRef: string;
  /** The `ciConfigHash` of the config it was judged under. */
  config: string;
};

export type CiPlan = {
  config: string;
  installationId: number;
  repoId: number;
  repo: string;
  number: number;
  title: string;
  head: string;
  baseRef: string;
  base: string;
  model: string | null;
  decisions: UnitDecision[];
  asks: AskScore[];
  inputTokens: number;
};

/** A saved plan's decisions, ask scores, and the base commit it was judged against. */
export type FoundPlan = {
  decisions: UnitDecision[];
  asks: AskScore[];
  base: string;
};

/** A workflow run's attempt, and the units its plan step told it to execute. */
export type CiRun = {
  installationId: number;
  repoId: number;
  runId: number;
  attempt: number;
  number: number;
  head: string;
  base: string;
  units: string[];
  /** The workflow file the run ran, which its passes count for. */
  workflow: string;
};

/** Where a unit last passed for a pull request, and when. */
export type UnitPass = { head: string; base: string; at: string };

/**
 * How long a workflow run's units wait for it to complete. Hosted jobs stop
 * after hours, but a run can sit waiting for approval for longer.
 */
export const CI_RUN_RETENTION_DAYS = 7;

export type LabelRun = {
  installationId: number;
  repoId: number;
  repo: string;
  number: number;
  title: string;
  type: "issue" | "pull request";
  model: string;
  groups: PreviewGroup[];
  decisions: LabelDecision[];
  added: string[];
  inputTokens: number;
};

export interface Store {
  hasLabelRun(repoId: number, number: number): Promise<boolean>;
  usage(installationId: number, period: string): Promise<number>;
  globalUsage(period: string): Promise<number>;
  addUsage(
    installationId: number,
    period: string,
    repo: string,
    kind: UsageKind,
    tokens: number,
  ): Promise<void>;
  saveLabelRun(run: LabelRun): Promise<void>;
  /** Whether `owner` now holds the claim; false if another job does. */
  claim(claim: Claim, owner: string): Promise<boolean>;
  /** Release the claim if `owner` still holds it. */
  release(claim: Claim, owner: string): Promise<void>;
  /** A plan's decisions and base, or null if there's none for that key yet. */
  findPlan(key: PlanKey): Promise<FoundPlan | null>;
  savePlan(plan: CiPlan): Promise<void>;
  /** Saves the units a run's attempt executes; the first save stands. */
  saveRun(run: CiRun): Promise<void>;
  /**
   * The units the given attempt of a run executes: its own, or the latest
   * earlier attempt's. Re-running only failed jobs skips the plan step, so
   * that attempt never asks and runs what the attempt before it planned.
   */
  findRun(
    repoId: number,
    runId: number,
    attempt: number,
  ): Promise<CiRun | null>;
  /** Records that every unit the run executed passed at its head and base. */
  savePasses(run: CiRun): Promise<void>;
  /**
   * Each unit's most recent pass for a pull request in the given workflow, by
   * unit id. Another workflow's passes say nothing about this one's jobs.
   */
  lastPasses(
    repoId: number,
    number: number,
    workflow: string,
  ): Promise<Map<string, UnitPass>>;
  saveInstallation(
    id: number,
    account: string,
    deleted: boolean,
  ): Promise<void>;
}

export class CloudflareStore implements Store {
  constructor(private readonly db: D1Database) {}

  async hasLabelRun(repoId: number, number: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        "SELECT 1 FROM label_runs WHERE repo_id = ? AND number = ? LIMIT 1",
      )
      .bind(repoId, number)
      .first();
    return row !== null;
  }

  async usage(installationId: number, period: string): Promise<number> {
    const tokens = await this.db
      .prepare(
        "SELECT SUM(input_tokens) AS tokens FROM usage WHERE installation_id = ? AND period = ?",
      )
      .bind(installationId, period)
      .first<number | null>("tokens");
    return tokens ?? 0;
  }

  /** An installation's usage per repository for a month; '' is unattributed. */
  async repoUsage(
    installationId: number,
    period: string,
  ): Promise<{ repo: string; tokens: number }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT repo, SUM(input_tokens) AS input_tokens FROM usage
         WHERE installation_id = ? AND period = ? GROUP BY repo`,
      )
      .bind(installationId, period)
      .all();
    return results.map((row) =>
      v.parse(
        v.pipe(
          v.object({ repo: v.string(), input_tokens: v.number() }),
          v.transform((r) => ({ repo: r.repo, tokens: r.input_tokens })),
        ),
        row,
      ),
    );
  }

  /** Items labeled per repository since a time, and when each last was. */
  async repoActivity(
    installationId: number,
    since: string,
  ): Promise<{ repo: string; labeled: number; lastLabeledAt: string }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT repo, COUNT(*) AS labeled, MAX(created_at) AS last
         FROM label_runs WHERE installation_id = ? AND created_at >= ?
         GROUP BY repo`,
      )
      .bind(installationId, since)
      .all();
    return results.map((row) =>
      v.parse(
        v.pipe(
          v.object({ repo: v.string(), labeled: v.number(), last: v.string() }),
          v.transform((r) => ({
            repo: r.repo,
            labeled: r.labeled,
            lastLabeledAt: sqliteTime(r.last),
          })),
        ),
        row,
      ),
    );
  }

  /** An installation's newest label runs across its repositories. */
  async installationRuns(
    installationId: number,
    limit: number,
  ): Promise<ActivityEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT repo, number, title, type, model, decisions, added, groups, input_tokens, created_at
         FROM label_runs WHERE installation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .bind(installationId, limit)
      .all();
    return results.map((row) => ({
      ...v.parse(RunRow, row),
      repo: v.parse(v.object({ repo: v.string() }), row).repo,
    }));
  }

  async globalUsage(period: string): Promise<number> {
    const tokens = await this.db
      .prepare("SELECT SUM(input_tokens) AS tokens FROM usage WHERE period = ?")
      .bind(period)
      .first<number | null>("tokens");
    return tokens ?? 0;
  }

  async addUsage(
    installationId: number,
    period: string,
    repo: string,
    kind: UsageKind,
    tokens: number,
  ) {
    await this.db
      .prepare(
        `INSERT INTO usage (installation_id, period, repo, kind, input_tokens) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (installation_id, period, repo, kind)
         DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens`,
      )
      .bind(installationId, period, repo, kind, tokens)
      .run();
  }

  async claim(claim: Claim, owner: string) {
    const result = await this.db
      .prepare(
        `INSERT INTO claims (kind, repo_id, number, key, owner) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (kind, repo_id, number, key) DO UPDATE
         SET owner = excluded.owner, claimed_at = datetime('now')
         WHERE claimed_at < datetime('now', ?)`,
      )
      .bind(
        claim.kind,
        claim.repoId,
        claim.number,
        claim.key,
        owner,
        `-${CLAIM_MINUTES} minutes`,
      )
      .run();
    return result.meta.changes > 0;
  }

  async release(claim: Claim, owner: string) {
    await this.db
      .prepare(
        `DELETE FROM claims
         WHERE kind = ? AND repo_id = ? AND number = ? AND key = ? AND owner = ?`,
      )
      .bind(claim.kind, claim.repoId, claim.number, claim.key, owner)
      .run();
  }

  async findPlan(key: PlanKey): Promise<FoundPlan | null> {
    const row = await this.db
      .prepare(
        `SELECT decisions, asks, base_sha FROM ci_plans
         WHERE repo_id = ? AND number = ? AND head_sha = ? AND base_ref = ? AND config = ?`,
      )
      .bind(key.repoId, key.number, key.head, key.baseRef, key.config)
      .first();
    if (row === null) return null;
    const plan = v.parse(
      v.object({
        decisions: v.string(),
        asks: v.string(),
        base_sha: v.string(),
      }),
      row,
    );
    return {
      decisions: v.parse(v.array(UnitDecision), JSON.parse(plan.decisions)),
      asks: v.parse(v.array(AskScore), JSON.parse(plan.asks)),
      base: plan.base_sha,
    };
  }

  async savePlan(plan: CiPlan) {
    // A redelivered webhook can plan the same key twice; the first plan stands.
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO ci_plans
           (installation_id, repo_id, repo, number, title, head_sha, base_ref, base_sha, config, model, decisions, asks, input_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        plan.installationId,
        plan.repoId,
        plan.repo,
        plan.number,
        plan.title,
        plan.head,
        plan.baseRef,
        plan.base,
        plan.config,
        plan.model,
        JSON.stringify(plan.decisions),
        JSON.stringify(plan.asks),
        plan.inputTokens,
      )
      .run();
  }

  async saveRun(run: CiRun) {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO ci_runs
           (installation_id, repo_id, run_id, run_attempt, number, head_sha, base_sha, units, workflow)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        run.installationId,
        run.repoId,
        run.runId,
        run.attempt,
        run.number,
        run.head,
        run.base,
        JSON.stringify(run.units),
        run.workflow,
      )
      .run();
  }

  async findRun(
    repoId: number,
    runId: number,
    attempt: number,
  ): Promise<CiRun | null> {
    const row = await this.db
      .prepare(
        `SELECT installation_id, run_attempt, number, head_sha, base_sha, units, workflow
         FROM ci_runs WHERE repo_id = ? AND run_id = ? AND run_attempt <= ?
         ORDER BY run_attempt DESC LIMIT 1`,
      )
      .bind(repoId, runId, attempt)
      .first();
    if (row === null) return null;
    const run = v.parse(
      v.object({
        installation_id: v.number(),
        run_attempt: v.number(),
        number: v.number(),
        head_sha: v.string(),
        base_sha: v.string(),
        units: v.string(),
        workflow: v.string(),
      }),
      row,
    );
    return {
      installationId: run.installation_id,
      repoId,
      runId,
      attempt: run.run_attempt,
      number: run.number,
      head: run.head_sha,
      base: run.base_sha,
      units: v.parse(v.array(v.string()), JSON.parse(run.units)),
      workflow: run.workflow,
    };
  }

  async savePasses(run: CiRun) {
    if (run.units.length === 0) return;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO unit_passes
         (installation_id, repo_id, number, unit, head_sha, base_sha, run_id, workflow)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    await this.db.batch(
      run.units.map((unit) =>
        insert.bind(
          run.installationId,
          run.repoId,
          run.number,
          unit,
          run.head,
          run.base,
          run.runId,
          run.workflow,
        ),
      ),
    );
  }

  async lastPasses(
    repoId: number,
    number: number,
    workflow: string,
  ): Promise<Map<string, UnitPass>> {
    const { results } = await this.db
      .prepare(
        `SELECT unit, head_sha, base_sha, passed_at FROM unit_passes p
         WHERE repo_id = ?1 AND number = ?2 AND workflow = ?3 AND id = (
           SELECT MAX(id) FROM unit_passes
           WHERE repo_id = p.repo_id AND number = p.number AND unit = p.unit
             AND workflow = p.workflow
         )`,
      )
      .bind(repoId, number, workflow)
      .all();
    return new Map(
      results.map((result) => {
        const row = v.parse(PassRow, result);
        return [
          row.unit,
          {
            head: row.head_sha,
            base: row.base_sha,
            at: sqliteTime(row.passed_at),
          },
        ];
      }),
    );
  }

  /**
   * The repository's most recently acted-on issues and pull requests, each
   * with its latest label run and latest plan, most recent first.
   */
  async recentActivity(repoId: number, limit: number): Promise<ActivityItem[]> {
    const { results } = await this.db
      .prepare(
        `WITH runs AS (
           SELECT * FROM label_runs l WHERE repo_id = ?1 AND id = (
             SELECT MAX(id) FROM label_runs
             WHERE repo_id = l.repo_id AND number = l.number
           )
         ),
         plans AS (
           SELECT * FROM ci_plans p WHERE repo_id = ?1 AND id = (
             SELECT MAX(id) FROM ci_plans
             WHERE repo_id = p.repo_id AND number = p.number
           )
         ),
         items AS (
           SELECT number, MAX(at) AS at FROM (
             SELECT number, created_at AS at FROM runs
             UNION ALL SELECT number, created_at FROM plans
           ) GROUP BY number ORDER BY at DESC LIMIT ?2
         )
         SELECT i.number,
           r.title AS run_title, r.type AS run_type, r.model AS run_model,
           r.decisions AS run_decisions, r.added AS run_added,
           r.groups AS run_groups, r.input_tokens AS run_input_tokens,
           r.created_at AS run_created_at,
           p.title AS plan_title, p.head_sha AS plan_head_sha,
           p.model AS plan_model, p.decisions AS plan_decisions,
           p.asks AS plan_asks,
           p.input_tokens AS plan_input_tokens, p.created_at AS plan_created_at
         FROM items i
         LEFT JOIN runs r ON r.number = i.number
         LEFT JOIN plans p ON p.number = i.number
         ORDER BY i.at DESC`,
      )
      .bind(repoId, limit)
      .all();
    return results.map(activityItem);
  }

  async saveLabelRun(run: LabelRun) {
    await this.db
      .prepare(
        `INSERT INTO label_runs
           (installation_id, repo_id, repo, number, title, type, model, decisions, added, groups, input_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        run.installationId,
        run.repoId,
        run.repo,
        run.number,
        run.title,
        run.type,
        run.model,
        JSON.stringify(run.decisions),
        JSON.stringify(run.added),
        JSON.stringify(run.groups),
        run.inputTokens,
      )
      .run();
  }

  async saveInstallation(id: number, account: string, deleted: boolean) {
    await this.db
      .prepare(
        `INSERT INTO installations (id, account, deleted) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           account = excluded.account,
           deleted = excluded.deleted,
           updated_at = datetime('now')`,
      )
      .bind(id, account, deleted ? 1 : 0)
      .run();
  }

  /**
   * Forgets an installation's runs, plans, workflow runs and unit passes, or
   * only some repositories'.
   */
  async forgetRuns(installationId: number, repoIds?: number[]) {
    const tables = ["label_runs", "ci_plans", "ci_runs", "unit_passes"];
    if (repoIds === undefined) {
      await this.db.batch(
        tables.map((table) =>
          this.db
            .prepare(`DELETE FROM ${table} WHERE installation_id = ?`)
            .bind(installationId),
        ),
      );
      return;
    }
    const removals = tables.flatMap((table) => {
      const remove = this.db.prepare(
        `DELETE FROM ${table} WHERE installation_id = ? AND repo_id = ?`,
      );
      return repoIds.map((id) => remove.bind(installationId, id));
    });
    if (removals.length > 0) await this.db.batch(removals);
  }

  /**
   * Deletes runs, plans and unit passes older than the given number of days,
   * and old claims and workflow runs.
   */
  async pruneRuns(days: number) {
    await this.db.batch([
      ...["label_runs", "ci_plans"].map((table) =>
        this.db
          .prepare(`DELETE FROM ${table} WHERE created_at < datetime('now', ?)`)
          .bind(`-${days} days`),
      ),
      this.db
        .prepare("DELETE FROM unit_passes WHERE passed_at < datetime('now', ?)")
        .bind(`-${days} days`),
      // A workflow run's units matter only until it completes.
      this.db
        .prepare("DELETE FROM ci_runs WHERE created_at < datetime('now', ?)")
        .bind(`-${CI_RUN_RETENTION_DAYS} days`),
      // A claim matters only while its job runs, and the run or plan it saves
      // keeps the work from repeating after that.
      this.db.prepare(
        "DELETE FROM claims WHERE claimed_at < datetime('now', '-1 day')",
      ),
    ]);
  }
}
