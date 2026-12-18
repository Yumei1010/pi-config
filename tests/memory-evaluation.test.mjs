import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateOffline } from "../scripts/eval-memory-offline.mjs";

test("offline retrieval benchmark guards first rank, injection, negative questions and budgets", async () => {
  const before = process.env.PI_CODING_AGENT_DIR;
  const fetch = globalThis.fetch;
  const result = await evaluateOffline({ prior: [], profile: true });
  assert.equal(process.env.PI_CODING_AGENT_DIR, before);
  assert.equal(globalThis.fetch, fetch);
  assert.equal(result.entries, 20);
  assert.equal(result.profile.entries, 500);
  assert.equal(result.profile.queries, 156);
  assert.ok(result.profile.medianMs >= 0 && result.profile.p95Ms >= result.profile.medianMs);
  assert.match(result.profile.decisionsSha256, /^[0-9a-f]{64}$/);
  for (const [mode, minimum] of [["bm25", 14], ["enriched", 20], ["mockHybrid", 22]]) {
    const stats = result[mode];
    assert.equal(stats.positives, 22);
    assert.equal(stats.negatives, 6);
    assert.ok(stats.hitAt1 >= minimum, mode);
    assert.ok(stats.visible >= minimum && stats.injectedHits >= minimum, mode);
    assert.equal(stats.emptyNegatives, 6);
    assert.equal(stats.emptyInjections, 6);
    assert.ok(stats.maxCharacters <= 2200 && stats.maxTokens <= 1100);
  }
});
