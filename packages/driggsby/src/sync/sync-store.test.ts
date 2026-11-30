// The copy's data: what an apply writes, and that a reader or a second sync
// never sees part of one. Where the copy may live is sync-store-place.test.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { CliError } from "../cli-error.ts";
import { DAMAGED_MESSAGE, FILE_FORMAT, isBusy, NEWER_MESSAGE, openStore, sqliteSupported, StoreBusy } from "./sync-store.ts";
import { answer, FIRST, inHome, read, sent } from "./test-support/store-fixtures.ts";

test("sync needs Node 22.13 or newer (23.4 or newer on 23)", () => {
  for (const version of ["22.13.0", "22.20.1", "23.4.0", "24.0.0", "26.1.0"]) assert.equal(sqliteSupported(version), true, version);
  for (const version of ["18.20.0", "20.18.0", "22.12.0", "23.3.0"]) assert.equal(sqliteSupported(version), false, version);
});

test("a first apply makes each table as declared, with its values, and records the tags and both times", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    assert.equal(store.path, copy);
    assert.equal(store.hasCopy, false);
    const result = store.apply(FIRST, "2026-12-01T15:30:05Z");
    assert.equal(store.hasCopy, true);
    store.close();

    assert.deepEqual(result.changed, ["cash_transactions", "holdings"]);
    assert.deepEqual(result.counts, { cash_transactions: 2, holdings: 2 });
    assert.equal(result.dataAsOf, "2026-12-01T15:30:00Z");
    const declared = read(copy, "select name, type from pragma_table_info('cash_transactions')").map((column) => [column.name, column.type]);
    assert.deepEqual(declared, [["transaction_ref", "TEXT"], ["amount", "REAL"], ["counts_as_spend", "BOOLEAN"], ["tags", "JSON TEXT"]]);
    assert.deepEqual(read(copy, "select typeof(amount) as kind, amount from cash_transactions order by transaction_ref"),
      [{ kind: "real", amount: 4.5 }, { kind: "real", amount: 61 }]);
    assert.deepEqual(read(copy, "select typeof(row_number) as kind from holdings limit 1"), [{ kind: "integer" }]);
    assert.deepEqual(read(copy, "select checked_at, data_as_of, format from driggsby_sync"),
      [{ checked_at: "2026-12-01T15:30:05Z", data_as_of: "2026-12-01T15:30:00Z", format: FILE_FORMAT }]);
    const reopened = await openStore(home);
    assert.equal(reopened.hasCopy, true);
    assert.deepEqual(reopened.heldTags(), { cash_transactions: "a.1", holdings: "h.1" });
    reopened.close();
  });
});

test("a later apply replaces only what was sent; an unchanged table keeps its rows and takes its new tag", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    const result = store.apply(answer({
      cash_transactions: sent("a.2", [["transaction_ref", "TEXT"], ["amount", "REAL"]], [["txn_three", 8.25]]),
      holdings: { tag: "h.2", unchanged: true },
    }, "2026-12-01T15:40:00Z"), "2026-12-01T15:40:05Z");
    assert.deepEqual(result.changed, ["cash_transactions"]);
    assert.deepEqual(store.heldTags(), { cash_transactions: "a.2", holdings: "h.2" });
    store.close();
    assert.deepEqual(read(copy, "select transaction_ref from cash_transactions"), [{ transaction_ref: "txn_three" }]);
    assert.equal(read(copy, "select count(*) as n from holdings")[0]?.n, 2);
  });
});

test("an apply with nothing new moves only when it was checked", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    const result = store.apply(answer({ cash_transactions: { tag: "a.1", unchanged: true }, holdings: { tag: "h.1", unchanged: true } }, "2026-12-01T16:00:00Z"),
      "2026-12-01T16:00:05Z");
    store.close();
    assert.deepEqual(result.changed, []);
    assert.equal(result.dataAsOf, "2026-12-01T15:30:00Z");
    assert.deepEqual(read(copy, "select checked_at, data_as_of from driggsby_sync"), [{ checked_at: "2026-12-01T16:00:05Z", data_as_of: "2026-12-01T15:30:00Z" }]);
  });
});

test("an apply that fails partway, a row too narrow or too wide, leaves the copy and tags as they were", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    for (const rows of [[["FAKEA"]], [["FAKEA", 1, 2]]]) {
      const broken = answer({
        cash_transactions: sent("a.9", [["transaction_ref", "TEXT"], ["amount", "REAL"]], [["txn_new", 1]]),
        holdings: { tag: "h.9", columns: [{ name: "ticker_symbol", type: "TEXT" }, { name: "quantity", type: "REAL" }], rows, rowCount: 1 },
      });
      assert.throws(() => store.apply(broken, "2026-12-01T15:35:00Z"));
    }
    assert.deepEqual(store.heldTags(), { cash_transactions: "a.1", holdings: "h.1" });
    store.close();
    assert.equal(read(copy, "select count(*) as n from cash_transactions")[0]?.n, 2);
  });
});

test("a reader mid-query keeps seeing the old rows while an apply lands, then sees the new ones", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    const reader = new DatabaseSync(copy);
    const count = (): unknown => reader.prepare("select count(*) as n from cash_transactions").get()?.n;
    reader.exec("begin");
    assert.equal(count(), 2);
    store.apply(answer({ cash_transactions: sent("a.3", [["transaction_ref", "TEXT"]], [["txn_x"], ["txn_y"], ["txn_z"]]) }), "2026-12-01T15:31:00Z");
    assert.equal(count(), 2);
    reader.exec("commit");
    assert.equal(count(), 3);
    reader.close();
    store.close();
  });
});

test("while another sync writes the file, an apply waits, then says busy and changes nothing; so does an open", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home, { busyTimeoutMs: 50 });
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    const other = new DatabaseSync(copy);
    other.exec("begin exclusive");
    assert.throws(() => store.apply(answer({ holdings: { tag: "h.4", unchanged: true } }), "2026-12-01T15:31:00Z"), (error: unknown) => error instanceof StoreBusy);
    other.exec("rollback");
    assert.deepEqual(store.heldTags(), { cash_transactions: "a.1", holdings: "h.1" });
    store.close();

    other.exec("pragma journal_mode = delete; begin exclusive; select count(*) from driggsby_sync");
    await assert.rejects(openStore(home, { busyTimeoutMs: 50 }), (error: unknown) => error instanceof StoreBusy);
    other.exec("rollback");
    other.close();
  });
});

// Two agents told to sync first, at once: the one that made the file and
// stops never takes it from the other, which fills it.
test("a sync that stops never removes the file another sync is filling", async () => {
  await inHome(async ({ home, copy }) => {
    const first = await openStore(home);
    const second = await openStore(home);
    first.close();
    second.apply(FIRST, "2026-12-01T15:30:05Z");
    second.close();
    assert.equal(existsSync(copy), true);
    assert.equal(read(copy, "select count(*) as n from holdings")[0]?.n, 2);
  });
});

test("an unchanged answer never overwrites a tag another sync wrote meanwhile", async () => {
  await inHome(async ({ home }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    const sentTags = store.heldTags();
    const other = await openStore(home);
    other.apply(answer({ holdings: sent("h.new", [["ticker_symbol", "TEXT"]], [["FAKEA"]]) }), "2026-12-01T15:31:00Z");
    other.close();
    store.apply(answer({ cash_transactions: { tag: "a.late", unchanged: true }, holdings: { tag: "h.late", unchanged: true } }), "2026-12-01T15:31:05Z", sentTags);
    assert.deepEqual(store.heldTags(), { cash_transactions: "a.late", holdings: "h.new" });
    store.close();
  });
});

test("a copy from an older format is rebuilt from a full answer, in place, keeping other tables, even while a reader has it open", async () => {
  await inHome(async ({ home, copy }) => {
    await openStore(home).then((store) => { store.close(); });
    const old = new DatabaseSync(copy);
    old.exec(
      "create table driggsby_sync (checked_at text, data_as_of text, format integer); insert into driggsby_sync values ('x', 'y', 0);" +
        "create table cash_transactions (old_column text); insert into cash_transactions values ('stale');" +
        "create table my_notes (note text); insert into my_notes values ('kept')",
    );
    const store = await openStore(home);
    assert.equal(store.hasCopy, true);
    assert.deepEqual(store.heldTags(), {});
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    store.close();
    old.close();
    assert.deepEqual(read(copy, "select name from sqlite_master where type = 'table' order by name").map((row) => row.name),
      ["cash_transactions", "driggsby_sync", "driggsby_sync_tags", "holdings", "my_notes"]);
    assert.equal(read(copy, "select format from driggsby_sync")[0]?.format, FILE_FORMAT);
    assert.deepEqual(read(copy, "select note from my_notes"), [{ note: "kept" }]);
  });
});

test("a copy written by a newer CLI is left as it is, with how to update", async () => {
  await inHome(async ({ home, copy }) => {
    await openStore(home).then((store) => { store.close(); });
    const newer = new DatabaseSync(copy);
    newer.exec(`create table driggsby_sync (checked_at text, data_as_of text, format integer); insert into driggsby_sync values ('x', 'y', ${String(FILE_FORMAT + 1)})`);
    newer.close();
    await assert.rejects(openStore(home), (error: unknown) => error instanceof CliError && error.message === NEWER_MESSAGE);
    assert.equal(read(copy, "select format from driggsby_sync")[0]?.format, FILE_FORMAT + 1);
  });
});

// A watch from an older CLI left running must never mark a newer CLI's
// copy as its own format: every newer run would then rebuild it whole.
test("an apply never sets the copy back from a newer format", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    const newer = new DatabaseSync(copy);
    newer.exec(`UPDATE driggsby_sync SET format = ${String(FILE_FORMAT + 1)}`);
    newer.close();
    assert.throws(() => store.apply(answer({ holdings: { tag: "h.2", unchanged: true } }), "2026-12-01T15:31:00Z", store.heldTags()),
      (error: unknown) => error instanceof CliError && error.message === NEWER_MESSAGE);
    store.close();
    assert.deepEqual(read(copy, "select format, checked_at from driggsby_sync"), [{ format: FILE_FORMAT + 1, checked_at: "2026-12-01T15:30:05Z" }]);
  });
});

test("the copy knows when it's still the file at its place, and when it was moved or deleted", { skip: process.platform === "win32" }, async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    assert.equal(store.stillAtPath(), true);
    rmSync(copy);
    assert.equal(store.stillAtPath(), false);
    store.close();
  });
});

test("a damaged copy says to move it away", async () => {
  await inHome(async ({ home, copy }) => {
    const first = await openStore(home);
    first.apply(FIRST, "2026-12-01T15:30:05Z");
    first.close();
    const bytes = readFileSync(copy);
    bytes.fill(0x41, 100, 4096);
    writeFileSync(copy, bytes);
    await assert.rejects(openStore(home), (error: unknown) => error instanceof CliError && error.message === DAMAGED_MESSAGE);
  });
});

test("a stored tag Driggsby wouldn't take back is never sent, so its table comes again whole", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    store.close();
    const edit = new DatabaseSync(copy);
    edit.exec(`update driggsby_sync_tags set tag = '${"x".repeat(300)}' where name = 'cash_transactions'`);
    edit.close();
    const reopened = await openStore(home);
    assert.deepEqual(reopened.heldTags(), { holdings: "h.1" });
    reopened.close();
  });
});

test("every SQLite busy code reads as busy, and nothing else does", () => {
  const coded = (errcode: number): Error => Object.assign(new Error("made-up"), { errcode });
  for (const code of [5, 261, 517, 773]) assert.equal(isBusy(coded(code)), true, String(code));
  for (const code of [6, 14, 26]) assert.equal(isBusy(coded(code)), false, String(code));
  assert.equal(isBusy(new Error("no code")), false);
});
