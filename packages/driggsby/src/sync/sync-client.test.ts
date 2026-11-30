import assert from "node:assert/strict";
import { test } from "node:test";

import { CliError } from "../cli-error.ts";
import { SIGN_IN_AGAIN_MESSAGE } from "../deploy/api-session.ts";
import { requestSync, SYNC_NOT_AVAILABLE_MESSAGE, type SyncAnswer, TROUBLE } from "./sync-client.ts";
import { firstAnswer, HOURLY_LIMIT_SENTENCE, hourlyLimit, sentTable, startFakeSyncService, type SyncReply } from "./test-support/fake-sync-service.ts";

const SESSION_TOKEN = "dgb_at_made_up";

async function ask(reply: SyncReply, held: Record<string, string> = {}, timeoutMs?: number): Promise<{ answer: SyncAnswer; seen: number }> {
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

test("it posts the held tags with the saved sign-in and no browser headers, and reads every table", async () => {
  const fake = await startFakeSyncService(() => ({ status: 200, payload: firstAnswer() }));
  try {
    const answer = await requestSync({ baseUrl: fake.baseUrl, token: SESSION_TOKEN }, { holdings: "t5.c5" });
    const [sent] = fake.seen;
    assert.ok(sent !== undefined);
    assert.deepEqual([sent.method, sent.url, sent.headers.authorization, sent.headers["content-type"], sent.headers.origin],
      ["POST", "/cli/sync", `Bearer ${SESSION_TOKEN}`, "application/json", undefined]);
    assert.deepEqual(JSON.parse(sent.body), { tables: { holdings: "t5.c5" } });

    assert.ok(answer.kind === "ok");
    assert.equal(answer.dataAsOf, "2026-12-01T15:30:00Z");
    const cash = answer.tables.cash_transactions;
    assert.ok(cash !== undefined && !("unchanged" in cash));
    assert.deepEqual(cash.columns.map((column) => column.type), ["TEXT", "REAL", "BOOLEAN", "JSON TEXT"]);
    assert.equal(cash.rowCount, 2);
    assert.deepEqual(cash.rows[1], ["txn_two", 61.2, 1, "[\"groceries\"]"]);
  } finally {
    await fake.close();
  }
});

test("an unchanged table carries only its tag, and a table this CLI doesn't know is left out", async () => {
  const payload = { data_as_of: "2026-12-01T15:31:00Z", tables: { holdings: { tag: "t5.c5", unchanged: true }, balance_history: sentTable("x.y", [["a", "TEXT"]], [["b"]]) } };
  const { answer } = await ask({ status: 200, payload });
  assert.ok(answer.kind === "ok");
  assert.deepEqual(answer.tables, { holdings: { tag: "t5.c5", unchanged: true } });
});

test("without Pro, Driggsby's sentence comes back cleaned for the terminal", async () => {
  const { answer } = await ask({ status: 402, payload: { error: "plan_required", error_description: "Driggsby Pro is needed for this.\u001b[31m" } });
  assert.ok(answer.kind === "needs-pro");
  assert.ok(answer.message.startsWith("Driggsby Pro is needed for this.") && !answer.message.includes("\u001b"), answer.message);
});

// The per-minute limit says to wait a minute (busy); the hourly one says so
// in Driggsby's own words.
test("a limit past a minute is Driggsby's sentence; a minute's limit and a server failure are busy", async () => {
  const limited = await ask(hourlyLimit());
  assert.ok(limited.answer.kind === "limited" && limited.answer.message === HOURLY_LIMIT_SENTENCE, JSON.stringify(limited.answer));

  for (const reply of [
    { status: 429, payload: { error: "rate_limited", error_description: "Please try again in a minute." }, headers: { "Retry-After": "60" } },
    { status: 429, payload: { error: "rate_limited" }, headers: { "Retry-After": "3600" } },
    { status: 503, payload: { error: "busy" } },
    { status: 502, raw: "<html>bad gateway</html>" },
  ]) {
    assert.equal((await ask(reply)).answer.kind, "busy", JSON.stringify(reply));
  }
});

test("a signed-out or wrong sign-in, and any other refusal, say what to do", async () => {
  assert.equal(await refused({ status: 401, payload: { error: "invalid_token" } }), SIGN_IN_AGAIN_MESSAGE);
  assert.equal(await refused({ status: 403, payload: { error: "cli_sign_in_required", error_description: "anything" } }), SYNC_NOT_AVAILABLE_MESSAGE);
  assert.equal(await refused({ status: 403, payload: { error: "no_workspace", error_description: "Finish setup first.\u0007" } }), "Finish setup first.");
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

test("an answer that isn't well formed is trouble, never written", async () => {
  const at = "2026-12-01T15:30:00Z";
  const bad: unknown[] = [
    "not an object",
    { tables: {} },
    { data_as_of: "\u001b[2J2026-12-01T15:30:00Z", tables: {} },
    { data_as_of: "yesterday", tables: {} },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [["ticker", "BLOB"]], []) } },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [["ticker; drop", "TEXT"]], []) } },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [["ticker", "TEXT"], ["ticker", "TEXT"]], []) } },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [], []) } },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [["ticker", "TEXT"]], [["a", "b"]]) } },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [["ticker", "TEXT"]], [[{ nested: true }]]) } },
    { data_as_of: at, tables: { holdings: sentTable("x.y", [["ticker", "TEXT"]], [[true]]) } },
    { data_as_of: at, tables: { holdings: { tag: 7, unchanged: true } } },
    { data_as_of: at, tables: { holdings: { tag: "has a space", unchanged: true } } },
    { data_as_of: at, tables: { holdings: { tag: "x".repeat(201), unchanged: true } } },
  ];
  for (const payload of bad) {
    assert.equal(await refused({ status: 200, payload }), TROUBLE, JSON.stringify(payload));
  }
});
