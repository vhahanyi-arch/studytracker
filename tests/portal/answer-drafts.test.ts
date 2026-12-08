import { test } from "node:test";
import assert from "node:assert/strict";
import { newerAnswerDraft, type AnswerDraft } from "../../lib/answer-drafts";

const draftAt = (savedAt: string, answer: string): AnswerDraft => ({
  rows: [{ question: "1", answer }],
  activeIndex: 0,
  mode: "typed",
  savedAt,
});

test("newerAnswerDraft picks the most recent savedAt between cloud and device", () => {
  assert.equal(newerAnswerDraft(null, null), null);

  const older = draftAt("2026-10-12T10:00:00.000Z", "old");
  const newer = draftAt("2026-10-12T10:05:00.000Z", "new");

  assert.deepEqual(newerAnswerDraft(older, null), { draft: older, source: "cloud" });
  assert.deepEqual(newerAnswerDraft(null, newer), { draft: newer, source: "device" });
  assert.deepEqual(newerAnswerDraft(older, newer), { draft: newer, source: "device" });
  assert.deepEqual(newerAnswerDraft(newer, older), { draft: newer, source: "cloud" });
  assert.deepEqual(newerAnswerDraft(older, older), { draft: older, source: "cloud" });
});
