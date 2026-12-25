import assert from "node:assert/strict";
import test from "node:test";
import cron from "node-cron";
import { createAgent, deleteAgent, updateAgent } from "./db.js";
import { syncScheduler } from "./scheduler.js";

// Disable the seeded provider job before any scheduler sync.
deleteAgent("dummy-agent");

test("restoring a valid cron expression after an invalid one recreates the job", () => {
  const schedule = "0 0 1 1 *";
  const agent = createAgent({
    name: "cron-recovery", trigger_type: "cron", trigger_config: schedule,
    provider: "claude", prompt: "", cwd: "", model: "", reasoning_effort: "",
    pre_script: "printf synthetic", pre_script_timeout_ms: 1_000,
    script_only: 1, lane_key: "", skip_permissions: 0, enabled: 1,
  });

  try {
    syncScheduler();
    assert.equal(cron.getTasks().size, 1);
    const original = [...cron.getTasks().values()][0];
    assert.equal(original.getStatus(), "idle");

    // Unchanged configuration must not create additional cron jobs.
    syncScheduler();
    assert.equal(cron.getTasks().size, 1);
    assert.equal([...cron.getTasks().values()][0], original);

    updateAgent(agent.id, { trigger_config: "not cron" });
    syncScheduler();
    assert.equal(cron.getTasks().size, 0);

    updateAgent(agent.id, { trigger_config: schedule });
    syncScheduler();
    assert.equal(cron.getTasks().size, 1);
    const restored = [...cron.getTasks().values()][0];
    assert.notEqual(restored.id, original.id);
    assert.equal(restored.getStatus(), "idle");

    updateAgent(agent.id, { enabled: 0 });
    syncScheduler();
    assert.equal(cron.getTasks().size, 0);
  } finally {
    deleteAgent(agent.id);
    syncScheduler();
    for (const task of cron.getTasks().values()) task.destroy();
  }
});
