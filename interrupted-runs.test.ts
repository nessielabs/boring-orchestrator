import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import db, { appendTranscript, createAgent, createRun, deleteAgent, failInterruptedRuns, finishRun, getRun, hasRunningRun } from "./db.js";

const here = dirname(fileURLToPath(import.meta.url));

function makeAgent(name: string, laneKey = "") {
  return createAgent({
    name, trigger_type: "manual", trigger_config: "", provider: "claude", prompt: "p", cwd: "",
    model: "claude-haiku-4-5", reasoning_effort: "", pre_script: "", pre_script_timeout_ms: 60000,
    script_only: 0, lane_key: laneKey, skip_permissions: 0, enabled: 0,
  });
}

test("interrupted runs are finished as errors so the agent and its lanes can run again", () => {
  const plain = makeAgent("interrupted-plain");
  const laned = makeAgent("interrupted-laned", "{{lane}}");
  try {
    const stuck = createRun(plain.id, "{}");
    appendTranscript(stuck.id, JSON.stringify({ type: "system", note: "partial" }));
    const stuckLane = createRun(laned.id, "{}", "lane-a");
    const ok = createRun(plain.id, "{}");
    finishRun(ok.id, "success", { duration_ms: 5, result_text: "done" });
    const failed = createRun(laned.id, "{}", "lane-b");
    finishRun(failed.id, "error", { result_text: "boom" });
    db.prepare("UPDATE runs SET finished_at = '2020-01-01 00:00:00' WHERE id IN (?, ?)").run(ok.id, failed.id);
    const okBefore = getRun(ok.id);
    const failedBefore = getRun(failed.id);

    assert.equal(hasRunningRun(plain.id), true);
    assert.equal(hasRunningRun(laned.id, "lane-a"), true);

    assert.equal(failInterruptedRuns(), 2);

    assert.equal(hasRunningRun(plain.id), false);
    assert.equal(hasRunningRun(laned.id, "lane-a"), false);
    assert.equal(hasRunningRun(laned.id), false);
    for (const id of [stuck.id, stuckLane.id]) {
      const run = getRun(id)!;
      assert.equal(run.status, "error");
      assert.ok(run.finished_at, "finished_at is set");
      assert.match(run.result_text ?? "", /orchestrator stopped before the run finished/i);
    }
    assert.deepEqual(JSON.parse(getRun(stuck.id)!.transcript), [{ type: "system", note: "partial" }]);
    assert.equal(getRun(stuckLane.id)!.lane, "lane-a");
    assert.deepEqual(getRun(ok.id), okBefore);
    assert.deepEqual(getRun(failed.id), failedBefore);

    assert.equal(failInterruptedRuns(), 0);
  } finally {
    deleteAgent(plain.id);
    deleteAgent(laned.id);
  }
});

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function startServer(env: Record<string, string>): { child: ChildProcess; output: () => string; exited: Promise<number | null> } {
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    cwd: here,
    env: childEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.on("error", (e) => { out += `\n[spawn error ${e.message}]`; });
  child.stdout!.on("data", (d) => { out += d; });
  child.stderr!.on("data", (d) => { out += d; });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => { out += `\n[exit ${code}]`; resolve(code); }));
  return { child, output: () => out, exited };
}

async function waitFor(check: () => boolean, what: string, output: () => string, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; output:\n${output()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("server finishes interrupted runs only after it owns the port", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "orchestrator-interrupted-"));
  const dbPath = join(dir, "orchestrator.db");
  const children: ChildProcess[] = [];
  const blocker = createServer();
  try {
    // Create the schema with the real module, then disable every agent so no
    // cron schedule can launch a provider while the server is up.
    const init = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import('./db.ts')"], {
      cwd: here, env: childEnv({ BORING_ORCHESTRATOR_DATABASE_PATH: dbPath }), stdio: "inherit",
    });
    assert.equal(await new Promise((r) => init.on("exit", r)), 0);

    const file = new Database(dbPath);
    file.prepare("UPDATE agents SET enabled = 0").run();
    file.prepare("INSERT INTO agents (id, name, trigger_type, prompt, enabled) VALUES ('a1', 'a1', 'manual', 'p', 0)").run();
    file.prepare("INSERT INTO runs (id, agent_id, lane, transcript) VALUES ('live', 'a1', 'lane-a', '[{\"n\":1}]')").run();
    file.prepare("INSERT INTO runs (id, agent_id, status, finished_at, result_text) VALUES ('done', 'a1', 'success', '2020-01-01 00:00:00', 'ok')").run();
    const doneBefore = file.prepare("SELECT * FROM runs WHERE id = 'done'").get();
    const status = () => (file.prepare("SELECT status FROM runs WHERE id = 'live'").get() as { status: string }).status;

    await new Promise<void>((r) => blocker.listen(0, () => r()));
    const port = String((blocker.address() as AddressInfo).port);
    const env = { BORING_ORCHESTRATOR_DATABASE_PATH: dbPath, PORT: port };

    // A second copy on a taken port must leave the first copy's live runs alone.
    const second = startServer(env);
    children.push(second.child);
    await waitFor(() => /EADDRINUSE/.test(second.output()), "EADDRINUSE", second.output);
    second.child.kill();
    await second.exited;
    assert.equal(status(), "running");

    await new Promise<void>((r) => blocker.close(() => r()));

    const first = startServer(env);
    children.push(first.child);
    await waitFor(() => /Running at/.test(first.output()), "server to listen", first.output);
    await waitFor(() => status() === "error", "interrupted run to be finished", first.output);
    first.child.kill();
    await first.exited;

    const live = file.prepare("SELECT * FROM runs WHERE id = 'live'").get() as any;
    assert.equal(live.status, "error");
    assert.ok(live.finished_at);
    assert.match(live.result_text, /orchestrator stopped before the run finished/i);
    assert.equal(live.transcript, '[{"n":1}]');
    assert.deepEqual(file.prepare("SELECT * FROM runs WHERE id = 'done'").get(), doneBefore);
    file.close();
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
    if (blocker.listening) blocker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
