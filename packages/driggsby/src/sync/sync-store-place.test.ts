// Where the copy lives: ~/.driggsby/driggsby.db, in a folder that is the
// account's own, and never a file that isn't a Driggsby copy. On macOS and
// Linux nothing at the place is changed until SQLite confirms a copy (or
// an empty new file); Windows has no owners or modes to check.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { CliError } from "../cli-error.ts";
import { CANT_OPEN_MESSAGE, checkFiles, checkFolder, FOLDER_NOT_PRIVATE_MESSAGE, makePrivate, NOT_A_COPY_MESSAGE, NOT_YOURS_MESSAGE, openStore } from "./sync-store.ts";
import { FIRST, inHome } from "./test-support/store-fixtures.ts";

const posix = { skip: process.platform === "win32" };
const uid = process.getuid?.() ?? 0;
const mode = (path: string): number => statSync(path).mode & 0o777;
const refusedWith = (text: string) => (error: unknown): boolean => error instanceof CliError && error.message.includes(text);

test("a missing ~/.driggsby is made private, and the copy is the account's alone", posix, async () => {
  await inHome(async ({ home, folder, copy }) => {
    const store = await openStore(home);
    store.apply(FIRST, "2026-12-01T15:30:05Z");
    store.close();
    assert.equal(mode(folder), 0o700);
    assert.equal(mode(copy), 0o600);
  });
});

test("an existing ~/.driggsby others can read but not write is used as it is", posix, async () => {
  await inHome(async ({ home, folder, copy }) => {
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);
    const store = await openStore(home);
    store.close();
    assert.equal(mode(folder), 0o755);
    assert.equal(mode(copy), 0o600);
  });
});

test("a ~/.driggsby other accounts can write to is refused and left exactly as it was", posix, async () => {
  for (const shared of [0o775, 0o777, 0o1777]) {
    await inHome(async ({ home, folder, copy }) => {
      mkdirSync(folder);
      chmodSync(folder, shared);
      await assert.rejects(openStore(home), refusedWith(FOLDER_NOT_PRIVATE_MESSAGE), shared.toString(8));
      assert.equal(statSync(folder).mode & 0o7777, shared);
      assert.equal(existsSync(copy), false);
    });
  }
});

test("a ~/.driggsby another account owns is refused", posix, async () => {
  await inHome(({ home }) => {
    assert.throws(() => {
      checkFolder(home, uid + 4242);
    }, refusedWith(FOLDER_NOT_PRIVATE_MESSAGE));
  });
});

// A link the person made is their choice; the folder it leads to is the
// one that must be theirs.
test("~/.driggsby reached through a link is judged by the folder it leads to", posix, async () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "driggsby-sync-elsewhere-"));
  try {
    mkdirSync(join(elsewhere, "private"), { mode: 0o700 });
    mkdirSync(join(elsewhere, "shared"));
    chmodSync(join(elsewhere, "shared"), 0o777);
    await inHome(async ({ home, folder }) => {
      symlinkSync(join(elsewhere, "private"), folder);
      const store = await openStore(home);
      store.close();
      assert.equal(existsSync(join(elsewhere, "private", "driggsby.db")), true);
    });
    await inHome(async ({ home, folder }) => {
      symlinkSync(join(elsewhere, "shared"), folder);
      await assert.rejects(openStore(home), refusedWith(FOLDER_NOT_PRIVATE_MESSAGE));
      assert.equal(existsSync(join(elsewhere, "shared", "driggsby.db")), false);
    });
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("a folder or a link where the copy or a file beside it belongs is refused, and what it leads to is left as it was", posix, async () => {
  for (const where of ["copy is a folder", "copy is a link", "log is a link"] as const) {
    await inHome(async ({ home, folder, copy }) => {
      mkdirSync(folder, { mode: 0o700 });
      const target = join(home, "notes.txt");
      writeFileSync(target, "made-up notes");
      chmodSync(target, 0o644);
      if (where === "copy is a folder") mkdirSync(copy);
      if (where === "copy is a link") symlinkSync(target, copy);
      if (where === "log is a link") symlinkSync(target, `${copy}-wal`);
      await assert.rejects(openStore(home), refusedWith(NOT_YOURS_MESSAGE), where);
      assert.equal(readFileSync(target, "utf8"), "made-up notes");
      assert.equal(mode(target), 0o644);
    });
  }
});

// A second name could be one the person keeps elsewhere (a planted link to
// their own file, say): SQLite would write log pages over it.
test("a file beside the copy with a second name is refused, and the file it names is left as it was", posix, async () => {
  await inHome(async ({ home, folder, copy }) => {
    mkdirSync(folder, { mode: 0o700 });
    const target = join(home, "notes.txt");
    writeFileSync(target, "made-up notes");
    linkSync(target, `${copy}-wal`);
    await assert.rejects(openStore(home), refusedWith(NOT_YOURS_MESSAGE));
    assert.equal(readFileSync(target, "utf8"), "made-up notes");
  });
});

// Checked over a read-only connection: opening another app's database
// read-write would fold its log into it, or roll back its journal.
test("another app's database with a log not yet folded in keeps its bytes and its log when refused", async () => {
  await inHome(async ({ home, folder, copy }) => {
    mkdirSync(folder, { mode: 0o700 });
    const theirs = join(home, "theirs.db");
    const writer = new DatabaseSync(theirs);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE budget (month TEXT); INSERT INTO budget VALUES ('2026-11')");
    copyFileSync(theirs, copy);
    copyFileSync(`${theirs}-wal`, `${copy}-wal`);
    writer.close();
    const before = [readFileSync(copy), readFileSync(`${copy}-wal`)];
    await assert.rejects(openStore(home), refusedWith(NOT_A_COPY_MESSAGE));
    assert.deepEqual([readFileSync(copy), readFileSync(`${copy}-wal`)], before);
  });
});

test("a file with a driggsby_sync table of another shape isn't a copy", async () => {
  await inHome(async ({ home, folder, copy }) => {
    mkdirSync(folder, { mode: 0o700 });
    const theirs = new DatabaseSync(copy);
    theirs.exec("CREATE TABLE driggsby_sync (note TEXT)");
    theirs.close();
    await assert.rejects(openStore(home), refusedWith(NOT_A_COPY_MESSAGE));
  });
});

test("a file beside the copy that another account owns is refused", posix, async () => {
  await inHome(async ({ home, copy }) => {
    const store = await openStore(home);
    store.close();
    assert.throws(() => {
      checkFiles(copy, uid + 4242);
    }, refusedWith(NOT_YOURS_MESSAGE));
  });
});

// A view alone, an index alone, or another app's mark on a file it hasn't
// filled yet makes a database someone else's too.
test("a file at the copy's place that isn't a Driggsby copy is never touched", posix, async () => {
  const kinds = ["a table of theirs", "a view alone", "another app's user_version", "another app's application_id", "not SQLite"] as const;
  for (const kind of kinds) {
    await inHome(async ({ home, folder, copy }) => {
      mkdirSync(folder, { mode: 0o700 });
      if (kind === "not SQLite") {
        writeFileSync(copy, "this is not a SQLite file at all, just made-up text");
      } else {
        const theirs = new DatabaseSync(copy);
        if (kind === "a table of theirs") theirs.exec("create table budget (month text, amount real); insert into budget values ('2026-11', 500)");
        if (kind === "a view alone") theirs.exec("create view budget as select '2026-11' as month");
        if (kind === "another app's user_version") theirs.exec("pragma user_version = 7");
        if (kind === "another app's application_id") theirs.exec("pragma application_id = 7");
        theirs.close();
      }
      chmodSync(copy, 0o644);
      const before = readFileSync(copy);
      await assert.rejects(openStore(home), refusedWith(NOT_A_COPY_MESSAGE), kind);
      assert.deepEqual(readFileSync(copy), before, kind);
      assert.equal(mode(copy), 0o644, kind);
      assert.equal(existsSync(`${copy}-wal`), false, kind);
    });
  }
});

test("once it is known to be a copy, it and the files beside it become the account's alone", posix, async () => {
  await inHome(async ({ home, copy }) => {
    const first = await openStore(home);
    first.apply(FIRST, "2026-12-01T15:30:05Z");
    first.close();
    chmodSync(copy, 0o644);
    writeFileSync(`${copy}-wal`, "");
    chmodSync(`${copy}-wal`, 0o644);
    const store = await openStore(home);
    assert.equal(mode(copy), 0o600);
    assert.equal(mode(`${copy}-wal`), 0o600);
    store.close();
  });
});

// A link that appears beside the copy after it was checked is refused,
// never followed.
test("narrowing a copy's modes never follows a link beside it", posix, async () => {
  await inHome(async ({ home, copy }) => {
    const first = await openStore(home);
    first.apply(FIRST, "2026-12-01T15:30:05Z");
    first.close();
    const target = join(home, "notes.txt");
    writeFileSync(target, "made-up notes");
    chmodSync(target, 0o644);
    symlinkSync(target, `${copy}-journal`);
    assert.throws(() => {
      makePrivate(copy, uid);
    }, refusedWith(NOT_YOURS_MESSAGE));
    assert.equal(mode(target), 0o644);
  });
});

test("a copy this account can't reach says so, never that it isn't a copy", { skip: process.platform === "win32" || uid === 0 }, async () => {
  await inHome(async ({ home, folder }) => {
    const first = await openStore(home);
    first.apply(FIRST, "2026-12-01T15:30:05Z");
    first.close();
    chmodSync(folder, 0o000);
    try {
      await assert.rejects(openStore(home), (error: unknown) => refusedWith(CANT_OPEN_MESSAGE)(error) && !refusedWith(NOT_A_COPY_MESSAGE)(error));
    } finally {
      chmodSync(folder, 0o700);
    }
  });
});
