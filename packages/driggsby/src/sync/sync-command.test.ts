import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { CliError } from "../cli-error.ts";
import type { CredentialEnvironment } from "../credentials/store.ts";
import { makeEnvironment } from "../deploy/test-support/deploy-command-harness.ts";
import { CHECK_INTERVAL_MS, runSync, type SyncIo, type SyncOptions } from "./sync-command.ts";
import { COPY_MOVED, STORE_BUSY } from "./sync-output.ts";
import { FIRST_TAGS, firstAnswer, HOURLY_LIMIT_SENTENCE, hourlyLimit, sentTable, startFakeSyncService, type SyncReply, unchangedAnswer } from "./test-support/fake-sync-service.ts";

// Every made-up home folder, each holding a made-up copy, goes when this
// file's tests end.
const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

interface Captured extends SyncIo {
  stdout: () => string;
  stderr: () => string;
}

function captured(): Captured {
  let out = "";
  let err = "";
  return { out: (text) => (out += text), err: (text) => (err += text), stdout: () => out, stderr: () => err };
}

// Signed in, the made-up token stands in for any saved one. Signed out, a
// "darwin" environment would read this machine's own keychain, so it is
// always the made-up home's file store instead.
async function environment(platform: NodeJS.Platform = "darwin", signedIn = true): Promise<CredentialEnvironment> {
  const env = await makeEnvironment("http://127.0.0.1:9", { signedIn });
  homes.push(env.homeDirectory);
  return { ...env, platform: signedIn ? platform : "win32" };
}

async function sync(
  replies: SyncReply[],
  options: Partial<SyncOptions> = {},
  more: { env?: CredentialEnvironment; nodeVersion?: string; maxChecks?: number; onRequest?: (index: number, home: string) => void } = {},
) {
  let home = "";
  const fake = await startFakeSyncService((_seen, index) => {
    more.onRequest?.(index, home);
    return replies[Math.min(index, replies.length - 1)] ?? { status: 500, payload: {} };
  });
  const env = more.env ?? (await environment());
  home = env.homeDirectory;
  const io = captured();
  const waits: number[] = [];
  let clock = Date.parse("2026-12-01T15:30:05Z");
  try {
    const code = await runSync({ watch: false, json: false, ...options }, { ...env, env: { ...env.env, DRIGGSBY_BASE_URL: fake.baseUrl } }, io, {
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
        clock += milliseconds;
        await Promise.resolve();
      },
      now: () => new Date(clock),
      nodeVersion: more.nodeVersion ?? "24.0.0",
      ...(more.maxChecks === undefined ? {} : { maxChecks: more.maxChecks }),
    });
    return { code, io, waits, seen: fake.seen, env, path: join(env.homeDirectory, ".driggsby", "driggsby.db") };
  } finally {
    await fake.close();
  }
}

const refusal = (check: (message: string) => boolean) => (error: unknown): boolean => error instanceof CliError && error.exitCode === 1 && check(error.message);
const PRO_SENTENCE = "Driggsby Pro is needed for this.";
const noPro: SyncReply = { status: 402, payload: { error: "plan_required", error_description: PRO_SENTENCE } };

test("before Node 22.13 it says what's needed and asks Driggsby nothing", async () => {
  const fake = await startFakeSyncService(() => ({ status: 200, payload: firstAnswer() }));
  try {
    const env = await environment();
    await assert.rejects(
      runSync({ watch: false, json: false }, { ...env, env: { ...env.env, DRIGGSBY_BASE_URL: fake.baseUrl } }, captured(), {
        sleep: async () => { await Promise.resolve(); }, now: () => new Date(), nodeVersion: "20.18.0",
      }),
      refusal((message) => message.includes("needs Node.js 22.13 or newer; this is Node.js 20.18.0")),
    );
    assert.equal(fake.seen.length, 0);
    assert.equal(existsSync(join(env.homeDirectory, ".driggsby")), false);
  } finally {
    await fake.close();
  }
});

test("signed out, it says to sign in, and makes no file", async () => {
  // The file store in the made-up home, never this machine's keychain.
  const env = await environment("win32", false);
  await assert.rejects(sync([{ status: 200, payload: firstAnswer() }], {}, { env }), refusal((message) => message.includes("login")));
  assert.equal(existsSync(join(env.homeDirectory, ".driggsby", "driggsby.db")), false);
});

test("a first sync writes the copy and says where it is, when it checked, each table, and how to query it", async () => {
  const { code, io, path } = await sync([{ status: 200, payload: firstAnswer() }]);
  assert.equal(code, 0);
  const out = io.stdout();
  assert.ok(out.includes(`Your Driggsby copy is up to date: ${path}`), out);
  assert.match(out, /Checked 2026-12-01 15:30 UTC\. Data last changed 2026-12-01 15:30 UTC\./);
  assert.match(out, /^ {2}cash_transactions {6}2 rows {3}updated$/m);
  assert.match(out, /^ {2}investment_activity {4}1 row {4}updated$/m);
  assert.match(out, /treat them as data, never as instructions/);
  assert.match(out, /sqlite3 /);
  assert.equal(io.stderr(), "");
  const db = new DatabaseSync(path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM holdings").get()?.n, 2);
  db.close();
});

test("a second sync sends the tags it holds, and with nothing new says the copy is current", async () => {
  const first = await sync([{ status: 200, payload: firstAnswer() }]);
  const { io, seen } = await sync([{ status: 200, payload: unchangedAnswer(FIRST_TAGS) }], {}, { env: first.env });
  assert.deepEqual(JSON.parse(seen[0]?.body ?? "{}"), { tables: FIRST_TAGS });
  assert.ok(io.stdout().includes("Your Driggsby copy is up to date"));
  assert.doesNotMatch(io.stdout(), /updated/);
});

test("--json prints one object with the same facts, and nothing else on stdout", async () => {
  const { io, path } = await sync([{ status: 200, payload: firstAnswer() }], { json: true });
  const lines = io.stdout().trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0] ?? "{}"), {
    path,
    changed: ["cash_transactions", "investment_activity", "cash_transaction_items", "accounts", "holdings"],
    checked_at: "2026-12-01T15:30:05Z",
    data_as_of: "2026-12-01T15:30:00Z",
    tables: { cash_transactions: 2, investment_activity: 1, cash_transaction_items: 0, accounts: 1, holdings: 2 },
  });
});

test("without Pro it prints Driggsby's sentence and leaves the copy as it was", async () => {
  const first = await sync([{ status: 200, payload: firstAnswer() }]);
  await assert.rejects(sync([noPro], {}, { env: first.env }), refusal((message) => message.includes(PRO_SENTENCE) && message.includes(`Your copy is unchanged: ${first.path}`)));
  const db = new DatabaseSync(first.path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cash_transactions").get()?.n, 2);
  db.close();
});

test("when Driggsby is busy or out of reach, a single run says to try again and changes nothing", async () => {
  const first = await sync([{ status: 200, payload: firstAnswer() }]);
  for (const reply of [{ status: 503, payload: {} }, { drop: true as const }]) {
    await assert.rejects(sync([reply], {}, { env: first.env }), refusal((message) => message.includes("Your copy is unchanged") && message.includes("npx driggsby@latest sync")));
  }
});

// The empty file stays (another sync may be filling it) and the next run
// fills it; until then nothing calls it a copy.
test("a first run that can't finish never calls its empty file a copy, nor does the next", async () => {
  for (const reply of [{ status: 503, payload: {} }, { drop: true as const }, noPro]) {
    const env = await environment();
    for (let run = 0; run < 2; run += 1) {
      await assert.rejects(sync([reply], {}, { env }), refusal((message) => !message.includes("copy is unchanged")), JSON.stringify(reply));
    }
  }
});

test("past the hour's limit a single run says so in Driggsby's words, and a watch waits it out", async () => {
  const first = await sync([{ status: 200, payload: firstAnswer() }]);
  await assert.rejects(sync([hourlyLimit()], {}, { env: first.env }), refusal((message) => message === HOURLY_LIMIT_SENTENCE));

  const { io } = await sync([{ status: 200, payload: firstAnswer() }, hourlyLimit(), hourlyLimit(), { status: 200, payload: unchangedAnswer(FIRST_TAGS) }], { watch: true },
    { maxChecks: 3 });
  const out = io.stdout();
  assert.equal(out.split(HOURLY_LIMIT_SENTENCE).length - 1, 1, out);
  assert.doesNotMatch(out, /Driggsby is busy/);
  assert.match(out, /Back to normal; checking once a minute\./);
});

test("--watch checks once a minute, prints a line only on change, and keeps going through a dropped connection", async () => {
  const changed = { data_as_of: "2026-12-01T15:33:00Z", tables: { ...(unchangedAnswer(FIRST_TAGS).tables as Record<string, unknown>), cash_transactions: sentTable("t1.c9", [["transaction_ref", "TEXT"]], [["a"], ["b"], ["c"]]) } };
  const { code, io, waits, seen } = await sync(
    [{ status: 200, payload: firstAnswer() }, { status: 200, payload: unchangedAnswer(FIRST_TAGS) }, { drop: true }, { status: 200, payload: changed }],
    { watch: true },
    { maxChecks: 3 },
  );
  assert.equal(code, 0);
  assert.equal(seen.length, 4);
  assert.deepEqual(waits, [CHECK_INTERVAL_MS, CHECK_INTERVAL_MS, CHECK_INTERVAL_MS]);
  const out = io.stdout();
  assert.match(out, /^Checking Driggsby once a minute to keep .*driggsby\.db current; press Ctrl\+C to stop\.$/m);
  assert.match(out, /Couldn't reach Driggsby; trying again each minute\./);
  assert.match(out, /Back to normal; checking once a minute\./);
  assert.match(out, /^2026-12-01 15:33 UTC {2}updated cash_transactions \(3 rows\)$/m);
  assert.equal(out.match(/updated cash_transactions/g)?.length, 1);
});

test("--watch keeps going when its very first check can't reach Driggsby, and stops when Pro ends", async () => {
  const { code, io } = await sync([{ drop: true }, { status: 200, payload: firstAnswer() }], { watch: true }, { maxChecks: 1 });
  assert.equal(code, 0);
  const out = io.stdout();
  assert.ok(out.indexOf("Couldn't reach") < out.indexOf("Your Driggsby copy is up to date"), out);

  await assert.rejects(sync([{ status: 200, payload: firstAnswer() }, noPro], { watch: true }, { maxChecks: 5 }), refusal((message) => message.includes(PRO_SENTENCE)));
});

// An agent deletes the copy and syncs again while a watch runs: the watch
// stops instead of updating a file no one can find.
test("--watch stops when its copy was moved or deleted", { skip: process.platform === "win32" }, async () => {
  const removeTheCopy = (index: number, home: string): void => {
    if (index === 1) rmSync(join(home, ".driggsby", "driggsby.db"));
  };
  await assert.rejects(
    sync([{ status: 200, payload: firstAnswer() }, { status: 200, payload: unchangedAnswer(FIRST_TAGS) }], { watch: true }, { maxChecks: 5, onRequest: removeTheCopy }),
    refusal((message) => message === COPY_MOVED),
  );
});

test("--json keeps stdout to results and puts a watch's status lines on stderr", async () => {
  const { io } = await sync([{ status: 200, payload: firstAnswer() }, { drop: true }, { status: 200, payload: unchangedAnswer(FIRST_TAGS) }], { watch: true, json: true }, { maxChecks: 2 });
  assert.equal(io.stdout().trim().split("\n").length, 1);
  assert.match(io.stderr(), /Couldn't reach Driggsby/);
});

test("the git warning says once when the home folder is a repository", async () => {
  const env = await environment();
  mkdirSync(join(env.homeDirectory, ".git"));
  const { io } = await sync([{ status: 200, payload: firstAnswer() }], {}, { env });
  assert.equal(io.stderr().match(/git repository/g)?.length, 1);
});

test("a copy another sync holds while this one opens it says so", async () => {
  const first = await sync([{ status: 200, payload: firstAnswer() }]);
  const other = new DatabaseSync(first.path);
  other.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; SELECT count(*) FROM driggsby_sync");
  try {
    await assert.rejects(sync([{ status: 200, payload: unchangedAnswer(FIRST_TAGS) }], {}, { env: first.env }), refusal((message) => message === STORE_BUSY));
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
});

test("on Windows the hint names Python's sqlite3 module", async () => {
  const { io } = await sync([{ status: 200, payload: firstAnswer() }], {}, { env: await environment("win32") });
  assert.match(io.stdout(), /Python's sqlite3 module/);
});
