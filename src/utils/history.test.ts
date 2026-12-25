import test from "node:test";
import assert from "node:assert/strict";
import { createHistory, pushSnapshot, redoSnapshot, undoSnapshot } from "./history";

test("undoSnapshot and redoSnapshot walk snapshots cleanly", () => {
  let history = createHistory();
  history = pushSnapshot(history, "v1", "v2");
  history = pushSnapshot(history, "v2", "v3");

  const u1 = undoSnapshot(history, "v3");
  assert.equal(u1.changed, true);
  assert.equal(u1.value, "v2");

  const u2 = undoSnapshot(u1.history, u1.value);
  assert.equal(u2.changed, true);
  assert.equal(u2.value, "v1");

  const u3 = undoSnapshot(u2.history, u2.value);
  assert.equal(u3.changed, false);
  assert.equal(u3.value, "v1");

  const r1 = redoSnapshot(u2.history, u2.value);
  assert.equal(r1.changed, true);
  assert.equal(r1.value, "v2");

  // New push clears redo future
  const branched = pushSnapshot(r1.history, "v2", "v2-branch");
  assert.equal(branched.future.length, 0);
});
