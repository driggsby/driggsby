// The copy's data: what an update writes, piece by piece, and that a reader
// or a second sync never sees part of one. Where the copy may live is
// sync-store-place.test.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { CliError } from "../cli-error.ts";
import { DAMAGED_MESSAGE, FILE_FORMAT, isBusy, NEWER_MESSAGE, StoreBusy } from "./sync-errors.ts";
import { openStore, sqliteSupported } from "./sync-store.ts";
import { answerFor, FakeDriggsby, inHome, read, update } from "./test-support/store-fixtures.ts";

const rowsOf = (copy: string, table: string, order = "1"): unknown[][] => read(copy, `select * from ${table} order by ${order}`).map((row) => Object.values(row));

test("sync needs Node 22.13 or newer (23.4 or newer on 23)", () => {
  for (const version of ["22.13.0", "22.20.1", "23.4.0", "24.0.0", "26.1.0"]) assert.equal(sqliteSupported(version), true, version);
  for (const version of ["18.20.0", "20.18.0", "22.12.0", "23.3.0"]) assert.equal(sqliteSupported(version), false, version);
});

test("a first update makes each table as declared, with its values, and records every tag and both times", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    assert.equal(store.path, copy);
    assert.equal(store.hasCopy, false);
    const result = update(store, driggsby);
    assert.equal(store.hasCopy, true);
    store.close();

    assert.deepEqual(result.changed, ["cash_transactions", "investment_activity", "cash_transaction_items", "accounts", "holdings"]);
    assert.deepEqual(result.counts, { cash_transactions: 3, investment_activity: 1, cash_transaction_items: 0, accounts: 1, holdings: 2 });
    assert.equal(result.dataAsOf, "2026-12-01T15:30:00Z");
    assert.deepEqual(read(copy, "select name, type from pragma_table_info('cash_transactions')").map((column) => [column.name, column.type]),
      [["transaction_ref", "TEXT"], ["posted_month", "TEXT"], ["amount", "REAL"], ["counts_as_spend", "BOOLEAN"], ["tags", "JSON TEXT"]]);
    assert.deepEqual(read(copy, "select typeof(amount) as kind from cash_transactions limit 1"), [{ kind: "real" }]);
    assert.deepEqual(read(copy, "select typeof(row_number) as kind from holdings limit 1"), [{ kind: "integer" }]);
    assert.deepEqual(read(copy, "select checked_at, data_as_of, format from driggsby_sync"),
      [{ checked_at: "2026-12-01T15:30:05Z", data_as_of: "2026-12-01T15:30:00Z", format: FILE_FORMAT }]);
    assert.equal(read(copy, "select count(*) as n from sqlite_master where type = 'index' and name = 'driggsby_sync_cash_transactions_piece'")[0]?.n, 1);

    const reopened = await openStore(home);
    assert.equal(reopened.hasCopy, true);
    const held = reopened.held();
    assert.deepEqual(Object.keys(held.cash_transactions?.pieces ?? {}).sort(), ["2026-10", "2026-11"]);
    assert.deepEqual(Object.keys(held.holdings?.pieces ?? {}), ["all"]);
    assert.deepEqual(answerFor(driggsby, held).tables.cash_transactions, { check: driggsby.checkOf("cash_transactions"), unchanged: true });
    reopened.close();
  });
});

// The command reads the tags before it takes the lock, a first time
// included.
test("a new file holds no tags, before any update has begun", async () => {
  await inHome(async ({ home }) => {
    const store = await openStore(home);
    assert.deepEqual(store.held(), {});
    store.close();
  });
});

test("a later update replaces exactly the months sent, removes months gone, and leaves the rest", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    driggsby.change((tables) => {
      const cash = tables.cash_transactions;
      assert.ok(cash !== undefined);
      cash.rows = [["txn_one", "2026-11", 4.5, 1, "[]"], ["txn_four", "2026-09", 3, 1, "[]"], ["txn_five", "2026-09", 2, 1, "[]"]];
    }, "2026-12-01T15:40:00Z");
    const result = update(store, driggsby, "2026-12-01T15:40:05Z");
    store.close();

    assert.deepEqual(result.changed, ["cash_transactions"]);
    assert.deepEqual(rowsOf(copy, "cash_transactions", "transaction_ref").map((row) => row[0]), ["txn_five", "txn_four", "txn_one"]);
    assert.deepEqual(read(copy, "select piece from driggsby_sync_pieces where name = 'cash_transactions' order by piece").map((row) => row.piece),
      ["2026-09", "2026-11"]);
    assert.equal(read(copy, "select count(*) as n from holdings")[0]?.n, 2);
    assert.deepEqual(read(copy, "select checked_at, data_as_of from driggsby_sync"), [{ checked_at: "2026-12-01T15:40:05Z", data_as_of: "2026-12-01T15:40:00Z" }]);
  });
});

// Only removed: the copy changed, so it says so, and when.
test("a month that's gone, with nothing else new, counts as a change", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    driggsby.change((tables) => {
      const cash = tables.cash_transactions;
      assert.ok(cash !== undefined);
      cash.rows = cash.rows.filter((row) => row[1] !== "2026-10");
    }, "2026-12-01T15:50:00Z");
    const result = update(store, driggsby, "2026-12-01T15:50:05Z");
    store.close();
    assert.deepEqual(result.changed, ["cash_transactions"]);
    assert.equal(result.dataAsOf, "2026-12-01T15:50:00Z");
    assert.equal(read(copy, "select count(*) as n from cash_transactions")[0]?.n, 2);
  });
});

// A date past 9999 prints a five-digit year: its month is no month.
test("rows whose month isn't YYYY-MM live in the piece other, and are replaced with it", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    driggsby.change((tables) => {
      tables.cash_transactions?.rows.push(["txn_far", "10000-01", 1, 1, "[]"], ["txn_none", null, 2, 1, "[]"]);
    });
    const store = await openStore(home);
    update(store, driggsby);
    driggsby.change((tables) => {
      const cash = tables.cash_transactions;
      assert.ok(cash !== undefined);
      cash.rows = cash.rows.filter((row) => row[0] !== "txn_none");
    });
    update(store, driggsby);
    store.close();
    assert.deepEqual(rowsOf(copy, "cash_transactions", "transaction_ref").map((row) => row[0]), ["txn_far", "txn_one", "txn_three", "txn_two"]);
  });
});

test("an update with nothing new moves only when it was checked", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    const result = update(store, driggsby, "2026-12-01T16:00:05Z");
    store.close();
    assert.deepEqual(result.changed, []);
    assert.equal(result.dataAsOf, "2026-12-01T15:30:00Z");
    assert.deepEqual(read(copy, "select checked_at, data_as_of from driggsby_sync"), [{ checked_at: "2026-12-01T16:00:05Z", data_as_of: "2026-12-01T15:30:00Z" }]);
  });
});

test("a table whose columns change is made again and filled whole", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    driggsby.change((tables) => {
      const cash = tables.cash_transactions;
      assert.ok(cash !== undefined);
      cash.columns = [["transaction_ref", "TEXT"], ["posted_month", "TEXT"], ["amount_usd", "REAL"]];
      cash.rows = cash.rows.map((row) => [row[0] ?? null, row[1] ?? null, row[2] ?? null]);
    });
    update(store, driggsby);
    store.close();
    assert.deepEqual(read(copy, "select name from pragma_table_info('cash_transactions')").map((column) => column.name), ["transaction_ref", "posted_month", "amount_usd"]);
    assert.equal(read(copy, "select count(*) as n from cash_transactions")[0]?.n, 3);
  });
});

// The copy claims a table's check only once it holds every listed piece,
// so the next check can't call a half-filled table current.
test("an update too large for one answer lands whole, at its commit, and claims each check only when complete", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    driggsby.rowsPerAnswer = 1;
    const store = await openStore(home);
    const reader = new DatabaseSync(copy);
    const pending = store.begin();
    const answer = answerFor(driggsby, pending.held());
    assert.equal(answer.complete, false);
    pending.apply(answer);
    assert.deepEqual(pending.held().cash_transactions?.check, null);
    assert.equal(reader.prepare("select count(*) as n from sqlite_master where name = 'cash_transactions'").get()?.n, 0, "nothing shows before the commit");
    pending.rollback();
    reader.close();

    update(store, driggsby);
    store.close();
    assert.equal(read(copy, "select count(*) as n from cash_transactions")[0]?.n, 3);
    assert.equal(read(copy, "select count(*) as n from driggsby_sync_tables where check_tag is not null")[0]?.n, 5);
  });
});

// Never trusting an answer's word for it: a check claimed while a listed
// piece is missing would let every later check skip that piece.
test("a check is never kept while a listed piece is missing, whatever the answer says", async () => {
  await inHome(async ({ home }) => {
    const store = await openStore(home);
    const pending = store.begin();
    const answer = answerFor(new FakeDriggsby(), {});
    const cash = answer.tables.cash_transactions;
    assert.ok(cash !== undefined && !("unchanged" in cash));
    answer.tables.cash_transactions = { ...cash, pieces: { "2026-11": cash.pieces["2026-11"] ?? [] } };
    pending.apply(answer);
    assert.equal(pending.held().cash_transactions?.check, null);
    pending.rollback();
    store.close();
  });
});

test("an update that fails partway leaves the copy and its tags as they were", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    const before = store.held();
    driggsby.change((tables) => {
      tables.holdings?.rows.push(["FAKEC", 1, 3]);
    });
    const pending = store.begin();
    pending.apply(answerFor(driggsby, pending.held()));
    pending.rollback();
    assert.deepEqual(store.held(), before);
    store.close();
    assert.equal(read(copy, "select count(*) as n from holdings")[0]?.n, 2);
  });
});

test("a reader mid-query keeps seeing the old rows while an update lands, then sees the new ones", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    const reader = new DatabaseSync(copy);
    const count = (): unknown => reader.prepare("select count(*) as n from cash_transactions").get()?.n;
    reader.exec("begin");
    assert.equal(count(), 3);
    driggsby.change((tables) => {
      tables.cash_transactions?.rows.push(["txn_new", "2026-11", 1, 1, "[]"]);
    });
    update(store, driggsby);
    assert.equal(count(), 3);
    reader.exec("commit");
    assert.equal(count(), 4);
    reader.close();
    store.close();
  });
});

test("while another sync writes the file, an update waits, then says busy and changes nothing; so does an open", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home, { busyTimeoutMs: 50 });
    update(store, new FakeDriggsby());
    const other = new DatabaseSync(copy);
    other.exec("begin exclusive");
    assert.throws(() => store.begin(), (error: unknown) => error instanceof StoreBusy);
    other.exec("rollback");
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
    update(second, new FakeDriggsby());
    second.close();
    assert.equal(existsSync(copy), true);
    assert.equal(read(copy, "select count(*) as n from holdings")[0]?.n, 2);
  });
});

test("a copy from format 1 is rebuilt from a full answer, in place, keeping other tables, even while a reader has it open", async () => {
  await inHome(async ({ home, copy }) => {
    await openStore(home).then((store) => { store.close(); });
    const old = new DatabaseSync(copy);
    old.exec(
      "create table driggsby_sync (checked_at text, data_as_of text, format integer); insert into driggsby_sync values ('x', 'y', 1);" +
        "create table driggsby_sync_tags (name text primary key, tag text not null); insert into driggsby_sync_tags values ('holdings', 'old.tag');" +
        "create table cash_transactions (old_column text); insert into cash_transactions values ('stale');" +
        "create table my_notes (note text); insert into my_notes values ('kept')",
    );
    const store = await openStore(home);
    assert.equal(store.hasCopy, true);
    assert.deepEqual(store.held(), {});
    update(store, new FakeDriggsby());
    store.close();
    old.close();
    assert.deepEqual(read(copy, "select name from sqlite_master where type = 'table' order by name").map((row) => row.name),
      ["accounts", "cash_transaction_items", "cash_transactions", "driggsby_sync", "driggsby_sync_pieces", "driggsby_sync_tables", "holdings",
        "investment_activity", "my_notes"]);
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
test("an update never sets the copy back from a newer format", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    update(store, new FakeDriggsby());
    const newer = new DatabaseSync(copy);
    newer.exec(`UPDATE driggsby_sync SET format = ${String(FILE_FORMAT + 1)}`);
    newer.close();
    assert.throws(() => store.begin(), (error: unknown) => error instanceof CliError && error.message === NEWER_MESSAGE);
    store.close();
    assert.deepEqual(read(copy, "select format, checked_at from driggsby_sync"), [{ format: FILE_FORMAT + 1, checked_at: "2026-12-01T15:30:05Z" }]);
  });
});

test("the copy knows when it's still the file at its place, and when it was moved or deleted", { skip: process.platform === "win32" }, async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    update(store, new FakeDriggsby());
    assert.equal(store.stillAtPath(), true);
    rmSync(copy);
    assert.equal(store.stillAtPath(), false);
    store.close();
  });
});

test("a damaged copy says to move it away", async () => {
  await inHome(async ({ home, copy }) => {
    const first = await openStore(home);
    update(first, new FakeDriggsby());
    first.close();
    const bytes = readFileSync(copy);
    bytes.fill(0x41, 100, 4096);
    writeFileSync(copy, bytes);
    await assert.rejects(openStore(home), (error: unknown) => error instanceof CliError && error.message === DAMAGED_MESSAGE);
  });
});

test("a stored tag or piece Driggsby wouldn't take back is never sent", async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    update(store, new FakeDriggsby());
    store.close();
    const edit = new DatabaseSync(copy);
    edit.exec(`update driggsby_sync_tables set check_tag = '${"x".repeat(32)}' where name = 'cash_transactions';` +
      "update driggsby_sync_pieces set piece = '2026-1' where name = 'cash_transactions' and piece = '2026-10'");
    edit.close();
    const reopened = await openStore(home);
    const cash = reopened.held().cash_transactions;
    assert.ok(cash !== undefined);
    assert.equal(cash.check, null);
    assert.deepEqual(Object.keys(cash.pieces), ["2026-11"]);
    reopened.close();
  });
});

// "all" is a piece only of a table kept whole, and a month only of a table
// split by month: a hand-added one of the other kind would otherwise be
// sent, missing from the listing, and its replacement would empty the
// whole table while every month kept its tag.
test("a hand-added piece of the other kind is never sent, and never empties a table", async () => {
  await inHome(async ({ home, copy }) => {
    const driggsby = new FakeDriggsby();
    const store = await openStore(home);
    update(store, driggsby);
    const edit = new DatabaseSync(copy);
    edit.exec(`insert into driggsby_sync_pieces values ('cash_transactions', 'all', '${"a".repeat(32)}'), ('accounts', '2026-11', '${"b".repeat(32)}')`);
    edit.close();
    const held = store.held();
    assert.deepEqual(Object.keys(held.cash_transactions?.pieces ?? {}).sort(), ["2026-10", "2026-11"]);
    assert.deepEqual(Object.keys(held.accounts?.pieces ?? {}), ["all"]);
    driggsby.change((tables) => { tables.cash_transactions?.rows.push(["txn_new", "2026-09", 1, 1, "[]"]); });
    update(store, driggsby);
    store.close();
    assert.equal(read(copy, "select count(*) as n from cash_transactions")[0]?.n, 4);
  });
});

test("every SQLite busy code reads as busy, and nothing else does", () => {
  const coded = (errcode: number): Error => Object.assign(new Error("made-up"), { errcode });
  for (const code of [5, 261, 517, 773]) assert.equal(isBusy(coded(code)), true, String(code));
  for (const code of [6, 14, 26]) assert.equal(isBusy(coded(code)), false, String(code));
  assert.equal(isBusy(new Error("no code")), false);
});
