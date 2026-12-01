// Made-up answers and made-up home folders for the copy store's tests.
// Every home a test makes is removed by the test that made it (inHome).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { type HeldCopy, readAnswer, type SyncAnswer } from "../sync-client.ts";
import type { ApplyResult, SyncStore } from "../sync-copy.ts";
import { FakeDriggsby } from "./fake-driggsby.ts";

export type OkAnswer = Extract<SyncAnswer, { kind: "ok" }>;

// What the made-up Driggsby answers a copy holding `held`, read as the CLI
// reads an answer.
export function answerFor(driggsby: FakeDriggsby, held: HeldCopy): OkAnswer {
  const tables = Object.fromEntries(
    Object.entries(held).map(([name, table]) => [name, table.check === null ? { pieces: table.pieces } : { check: table.check, pieces: table.pieces }]),
  );
  const answer = readAnswer(driggsby.answer(JSON.stringify({ version: 2, tables })));
  if (answer?.kind !== "ok") throw new Error("the made-up answer didn't read");
  return answer;
}

// One whole update, as the command makes one: answers until complete,
// then one commit.
export function update(store: SyncStore, driggsby: FakeDriggsby, checkedAt = "2026-12-01T15:30:05Z"): ApplyResult {
  const copy = store.begin();
  try {
    // As the command does: until Driggsby says complete and the copy's own
    // rule agrees.
    let answer = answerFor(driggsby, copy.held());
    let unfinished = copy.apply(answer);
    while (!answer.complete || unfinished.length > 0) {
      answer = answerFor(driggsby, copy.held());
      unfinished = copy.apply(answer);
    }
    return copy.commit(checkedAt, answer.dataAsOf);
  } catch (error) {
    copy.rollback();
    throw error;
  }
}

export { FakeDriggsby };

export interface Home {
  home: string;
  folder: string;
  copy: string;
}

// A made-up home folder for one test, removed when the test's work ends.
export async function inHome(work: (home: Home) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "driggsby-sync-home-"));
  try {
    await work({ home, folder: join(home, ".driggsby"), copy: join(home, ".driggsby", "driggsby.db") });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function read(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}
