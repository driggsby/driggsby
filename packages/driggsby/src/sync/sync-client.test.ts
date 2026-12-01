import assert from "node:assert/strict";
import { test } from "node:test";

import { CliError } from "../cli-error.ts";
import { SIGN_IN_AGAIN_MESSAGE } from "../deploy/api-session.ts";
import { type HeldCopy, pieceOf, requestSync, SYNC_NOT_AVAILABLE_MESSAGE, type SyncAnswer, TROUBLE } from "./sync-client.ts";
import { FakeDriggsby } from "./test-support/fake-driggsby.ts";
import { HOURLY_LIMIT_SENTENCE, hourlyLimit, startFakeSyncService, type SyncReply } from "./test-support/fake-sync-service.ts";

const SESSION_TOKEN = "dgb_at_made_up";

async function ask(reply: SyncReply, held: HeldCopy = {}, timeoutMs?: number): Promise<{ answer: SyncAnswer; seen: number }> {
  const fake = await startFakeSyncService(() => reply);
  try {
    const answer = await requestSync({ baseUrl: fake.baseUrl, token: SESSION_TOKEN }, held, timeoutMs === undefined ? {} : { timeoutMs });
    return { answer, seen: fake.seen.length };
  } finally {
    await fake.close();
  }
}

async function refused(reply: SyncReply): Promise<string> {
  try {
    await ask(reply);
  } catch (error) {
    if (error instanceof CliError) return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
}

const first = (): Record<string, unknown> => new FakeDriggsby().answer(JSON.stringify({ version: 2, tables: {} }));

test("it posts the held tags with the saved sign-in and no browser headers, and reads every table", async () => {
  const fake = await startFakeSyncService(() => ({ status: 200, payload: first() }));
  try {
    const held: HeldCopy = { holdings: { check: "b".repeat(32), pieces: { all: "a".repeat(32) } }, accounts: { check: null, pieces: {} } };
    const answer = await requestSync({ baseUrl: fake.baseUrl, token: SESSION_TOKEN }, held);
    const [sent] = fake.seen;
    assert.ok(sent !== undefined);
    assert.deepEqual([sent.method, sent.url, sent.headers.authorization, sent.headers["content-type"], sent.headers.origin],
      ["POST", "/cli/sync", `Bearer ${SESSION_TOKEN}`, "application/json", undefined]);
    assert.deepEqual(JSON.parse(sent.body), { version: 2, tables: { holdings: { check: "b".repeat(32), pieces: { all: "a".repeat(32) } }, accounts: { pieces: {} } } });

    assert.ok(answer.kind === "ok");
    assert.equal(answer.dataAsOf, "2026-12-01T15:30:00Z");
    assert.equal(answer.checkAgainAfterMs, 60_000);
    assert.equal(answer.complete, true);
    const cash = answer.tables.cash_transactions;
    assert.ok(cash !== undefined && !("unchanged" in cash));
    assert.equal(cash.pieceColumn, "posted_month");
    assert.deepEqual(cash.columns.map((column) => column.type), ["TEXT", "TEXT", "REAL", "BOOLEAN", "JSON TEXT"]);
    assert.deepEqual(Object.keys(cash.manifest).sort(), ["2026-10", "2026-11"]);
    assert.deepEqual(cash.pieces["2026-10"], [["txn_three", "2026-10", 8.25, 1, "[]"]]);
    const holdings = answer.tables.holdings;
    assert.ok(holdings !== undefined && !("unchanged" in holdings));
    assert.equal(holdings.pieceColumn, null);
  } finally {
    await fake.close();
  }
});

test("an unchanged table carries only its check, and a table this CLI doesn't know is left out", async () => {
  const payload = { ...first(), tables: { holdings: { check: "b".repeat(32), unchanged: true }, balance_history: { check: "d".repeat(32), unchanged: true } } };
  const { answer } = await ask({ status: 200, payload });
  assert.ok(answer.kind === "ok");
  assert.deepEqual(answer.tables, { holdings: { check: "b".repeat(32), unchanged: true } });
});

test("a month files under itself; anything else under other", () => {
  assert.equal(pieceOf("2025-06"), "2025-06");
  for (const value of [null, 202506, "10000-01", "2025-6", "２０２５-06", "2025-06\n", ""]) assert.equal(pieceOf(value), "other", JSON.stringify(value));
});

test("without Pro, Driggsby's sentence comes back cleaned for the terminal", async () => {
  const { answer } = await ask({ status: 402, payload: { error: "plan_required", error_description: "Driggsby Pro is needed for this.\u001b[31m" } });
  assert.ok(answer.kind === "needs-pro");
  assert.ok(answer.message.startsWith("Driggsby Pro is needed for this.") && !answer.message.includes("\u001b"), answer.message);
});

// The per-minute limit says to wait a minute (busy, with how long); the
// hourly one says so in Driggsby's own words.
test("a limit past a minute is Driggsby's sentence; a minute's limit and a server failure are busy, with any short wait given", async () => {
  const limited = await ask(hourlyLimit());
  assert.ok(limited.answer.kind === "limited" && limited.answer.message === HOURLY_LIMIT_SENTENCE, JSON.stringify(limited.answer));

  const cases: [SyncReply, number | null][] = [
    [{ status: 429, payload: { error: "rate_limited", error_description: "Please try again in a minute." }, headers: { "Retry-After": "60" } }, 60_000],
    [{ status: 429, payload: { error: "rate_limited" }, headers: { "Retry-After": "3600" } }, null],
    [{ status: 503, payload: { error: "busy" } }, null],
    [{ status: 503, payload: { error: "busy" }, headers: { "Retry-After": "nonsense" } }, null],
    // A busy Driggsby may ask for a longer wait, up to an hour.
    [{ status: 503, payload: { error: "busy" }, headers: { "Retry-After": "300" } }, 300_000],
    [{ status: 503, payload: { error: "busy" }, headers: { "Retry-After": "7200" } }, null],
    [{ status: 502, raw: "<html>bad gateway</html>" }, null],
  ];
  for (const [reply, wait] of cases) {
    assert.deepEqual((await ask(reply)).answer, { kind: "busy", retryAfterMs: wait }, JSON.stringify(reply));
  }
});

test("a signed-out or wrong sign-in, and any other refusal, say what to do", async () => {
  assert.equal(await refused({ status: 401, payload: { error: "invalid_token" } }), SIGN_IN_AGAIN_MESSAGE);
  assert.equal(await refused({ status: 403, payload: { error: "cli_sign_in_required", error_description: "anything" } }), SYNC_NOT_AVAILABLE_MESSAGE);
  assert.equal(await refused({ status: 403, payload: { error: "no_workspace", error_description: "Finish setup first.\u0007" } }), "Finish setup first.");
  assert.equal(await refused({ status: 422, payload: { error: "copy_too_large", error_description: "A month is too large for a copy." } }),
    "A month is too large for a copy.");
  assert.equal(await refused({ status: 400, raw: "not json" }), TROUBLE);
});

test("a dropped connection, a redirect, or no answer in time never reads as data", async () => {
  const cases: [SyncReply, string][] = [
    [{ drop: true }, "offline"],
    [{ status: 302, raw: "", headers: { Location: "http://127.0.0.1:9/elsewhere" } }, "offline"],
    [{ hang: true }, "busy"],
  ];
  for (const [reply, expected] of cases) {
    const { answer, seen } = await ask(reply, {}, 200);
    assert.equal(answer.kind, expected, JSON.stringify(reply));
    assert.equal(seen, 1, "a redirect is never followed");
  }
});

test("a download that drops or stalls partway is offline or busy, never an answer this CLI can't read", async () => {
  assert.equal((await ask({ partway: "drop" }, {}, 300)).answer.kind, "offline");
  assert.equal((await ask({ partway: "stall" }, {}, 300)).answer.kind, "busy");
});

// Every rule an answer must meet before anything is written: a row filed
// under a piece whose replacement wouldn't remove it is refused like any
// other malformed answer.
test("an answer that isn't well formed is trouble, never written", async () => {
  const good = first();
  const withTable = (name: string, change: (table: Record<string, unknown>) => void): Record<string, unknown> => {
    const copy = structuredClone(good) as { tables: Record<string, Record<string, unknown>> };
    const table = copy.tables[name];
    assert.ok(table !== undefined);
    change(table);
    return copy;
  };
  const bad: unknown[] = [
    "not an object",
    { ...good, data_as_of: "\u001b[2J2026-12-01T15:30:00Z" },
    { ...good, data_as_of: "yesterday" },
    { ...good, complete: "yes" },
    { ...good, check_again_after: 0 },
    { ...good, check_again_after: 1.5 },
    { ...good, check_again_after: undefined },
    withTable("holdings", (table) => { table.columns = [{ name: "ticker", type: "BLOB" }]; }),
    withTable("holdings", (table) => { table.columns = [{ name: "ticker; drop", type: "TEXT" }]; }),
    withTable("holdings", (table) => { table.columns = []; }),
    withTable("holdings", (table) => { table.pieces = { all: [["FAKEA", 1]] }; }),
    withTable("holdings", (table) => { table.pieces = { all: [["FAKEA", { nested: true }, 1]] }; }),
    withTable("holdings", (table) => { table.pieces = { all: [["FAKEA", true, 1]] }; }),
    withTable("holdings", (table) => { table.manifest = { "2026-11": "c".repeat(32) }; table.pieces = {}; }),
    withTable("holdings", (table) => { table.check = 7; }),
    withTable("holdings", (table) => { table.check = "has a space"; }),
    // Only a tag Driggsby would take back: 32 lowercase hex characters.
    withTable("holdings", (table) => { table.check = "x".repeat(32); }),
    withTable("holdings", (table) => { table.check = "C".repeat(32); }),
    // A key every object inherits is no listed piece.
    withTable("holdings", (table) => { table.pieces = { constructor: [] }; }),
    withTable("cash_transactions", (table) => { table.pieces = { toString: [] }; }),
    withTable("cash_transactions", (table) => { table.piece_column = "missing_column"; }),
    withTable("cash_transactions", (table) => { table.piece_column = "amount"; }),
    withTable("cash_transactions", (table) => { table.manifest = { all: "c".repeat(32) }; table.pieces = {}; }),
    withTable("cash_transactions", (table) => { table.manifest = { "2026-6": "c".repeat(32) }; table.pieces = {}; }),
    withTable("cash_transactions", (table) => { table.manifest = { "2026-11": "x".repeat(201) }; table.pieces = {}; }),
    withTable("cash_transactions", (table) => { table.pieces = { "2026-09": [] }; }),
    withTable("cash_transactions", (table) => { table.pieces = { "2026-10": [["txn_x", "2026-11", 1, 1, "[]"]] }; }),
    withTable("cash_transactions", (table) => { table.manifest = { other: "c".repeat(32) }; table.pieces = { other: [["txn_x", "2026-11", 1, 1, "[]"]] }; }),
    withTable("cash_transactions", (table) => {
      table.manifest = Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`${String(1000 + Math.floor(index / 12))}-${String((index % 12) + 1).padStart(2, "0")}`, "c".repeat(32)]));
      table.pieces = {};
    }),
    { ...good, tables: { ...(good.tables as Record<string, unknown>), holdings: { check: "h", unchanged: "true" } } },
  ];
  for (const payload of bad) {
    assert.equal(await refused({ status: 200, payload }), TROUBLE, JSON.stringify(payload).slice(0, 300));
  }
});
