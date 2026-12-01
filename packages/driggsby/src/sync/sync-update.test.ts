// One check, at its edges: what a check reports when the copy itself can't
// be read. The rest of a check runs through the command's tests.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SyncStore } from "./sync-copy.ts";
import { StoreBusy } from "./sync-errors.ts";
import { check } from "./sync-update.ts";

const unreachable = { baseUrl: "http://127.0.0.1:9", token: "dgb_at_made_up" };
const clock = { sleep: async (): Promise<void> => { await Promise.resolve(); }, now: () => new Date() };

function storeWhoseTagsThrow(error: Error): SyncStore {
  return {
    path: "/made-up/driggsby.db",
    hasCopy: true,
    held: () => { throw error; },
    begin: () => { throw new Error("never begun"); },
    stillAtPath: () => true,
    close: () => undefined,
  };
}

// Another program holding the file while its tags are read: the same as
// another sync holding it, never a generic failure that ends a watch.
test("a copy held by another program while its tags are read reports as busy", async () => {
  assert.deepEqual(await check(storeWhoseTagsThrow(new StoreBusy()), unreachable, clock), { kind: "store-busy" });
});

test("any other failure reading the tags is the caller's to report", async () => {
  await assert.rejects(check(storeWhoseTagsThrow(new Error("made-up")), unreachable, clock), /made-up/);
});
