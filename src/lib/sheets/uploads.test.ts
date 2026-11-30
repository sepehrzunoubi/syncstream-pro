import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSheetUpload, saveSheetUpload } from "./uploads";

test("workbook upload parts are immutable, scoped to the owner, and read only when complete", async () => {
  const first = new Uint8Array([1, 2]);
  const last = new Uint8Array([3, 4]);
  const part = { userId: "alice", name: "Template.xlsx", uploadId: null, part: 0, count: 2, bytes: first };
  const id = await saveSheetUpload(part, null);
  assert.ok(id);
  assert.equal(await loadSheetUpload("alice", id, null), null);
  assert.equal(await saveSheetUpload({ ...part, userId: "bob", uploadId: id, part: 1, bytes: last }, null), null);

  assert.equal(await saveSheetUpload({ ...part, uploadId: id, part: 1, bytes: last }, null), id);
  assert.equal(await saveSheetUpload({ ...part, uploadId: id, part: 1, bytes: first }, null), id);
  assert.equal(await loadSheetUpload("bob", id, null), null);
  assert.deepEqual(await loadSheetUpload("alice", id, null), { name: "Template.xlsx", bytes: Buffer.from([1, 2, 3, 4]) });
});
