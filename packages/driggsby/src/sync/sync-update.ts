// One check of the copy against Driggsby: send the tags it holds and, when
// anything is new, land every answer it takes in one update of the copy,
// committed once. A first copy too large for one answer takes several in a
// row; partway, a short slow-down, a busy Driggsby or a dropped connection
// is waited out (up to ten minutes without progress), so a large copy takes longer
// but finishes rather than starting over. Anything else partway rolls the
// whole update back, leaving the copy as it was.
import type { DeploySession } from "../deploy/api-session.ts";
import { type HeldCopy, requestSync, SYNC_TABLES, type SyncAnswer } from "./sync-client.ts";
import type { ApplyResult, CopyUpdate, SyncStore } from "./sync-copy.ts";
import { StoreBusy } from "./sync-errors.ts";
import { isoSeconds } from "./sync-output.ts";

type OkAnswer = Extract<SyncAnswer, { kind: "ok" }>;
type NotOk = Exclude<SyncAnswer, { kind: "ok" }>;
export type Outcome = { kind: "applied"; result: ApplyResult; checkedAt: string; checkAgainMs: number } | NotOk | { kind: "store-busy" };

export interface Clock {
  sleep: (milliseconds: number) => Promise<void>;
  now: () => Date;
}

// An update that needs more answers than this isn't settling: it rolls
// back, and the next check starts again.
export const MAX_ANSWERS = 200;
export const PARTWAY_PATIENCE_MS = 10 * 60_000;
// The wait before asking again partway, when Driggsby names none.
export const PARTWAY_RETRY_MS = 5_000;

export async function check(store: SyncStore, session: DeploySession, clock: Clock): Promise<Outcome> {
  let sent: HeldCopy;
  try {
    sent = store.held();
  } catch (error) {
    if (error instanceof StoreBusy) return { kind: "store-busy" };
    throw error;
  }
  const first = await requestSync(session, sent);
  if (first.kind !== "ok") return first;
  let update: CopyUpdate;
  try {
    update = store.begin();
  } catch (error) {
    if (error instanceof StoreBusy) return { kind: "store-busy" };
    throw error;
  }
  try {
    const last = await fill(update, first, sent, session, clock);
    if (last.kind !== "ok") {
      update.rollback();
      return last;
    }
    const checkedAt = isoSeconds(clock.now());
    return { kind: "applied", result: update.commit(checkedAt, last.dataAsOf), checkedAt, checkAgainMs: last.checkAgainAfterMs };
  } catch (error) {
    update.rollback();
    if (error instanceof StoreBusy) return { kind: "store-busy" };
    throw error;
  }
}

// Lands answers until one completes the copy; returns that last answer.
async function fill(update: CopyUpdate, first: OkAnswer, sent: HeldCopy, session: DeploySession, clock: Clock): Promise<SyncAnswer> {
  let answer = first;
  // Another sync wrote the copy between reading its tags and taking the
  // lock: the answer was for tags it no longer holds, so ask again.
  if (!sameHeld(update.held(), sent)) {
    const again = await requestSync(session, update.held());
    if (again.kind !== "ok") return again;
    answer = again;
  }
  for (let answers = 1; ; answers += 1) {
    // Driggsby's word that it's complete, and the copy's own: a table it
    // made again (edited by hand) may lack pieces Driggsby thought it held.
    const unfinished = update.apply(answer);
    if (answer.complete && unfinished.length === 0) return answer;
    if (answers >= MAX_ANSWERS) return { kind: "busy", retryAfterMs: null };
    // Ten minutes without progress: each answer that lands starts the
    // patience again.
    const next = await nextAnswer(update.held(), session, clock, clock.now().getTime() + PARTWAY_PATIENCE_MS);
    if (next.kind !== "ok") return next;
    answer = next;
  }
}

async function nextAnswer(held: HeldCopy, session: DeploySession, clock: Clock, giveUpAt: number): Promise<SyncAnswer> {
  for (;;) {
    const answer = await requestSync(session, held);
    if (answer.kind !== "busy" && answer.kind !== "offline") return answer;
    const wait = answer.kind === "busy" && answer.retryAfterMs !== null ? answer.retryAfterMs : PARTWAY_RETRY_MS;
    if (clock.now().getTime() + wait > giveUpAt) return answer;
    await clock.sleep(wait);
  }
}

function sameHeld(a: HeldCopy, b: HeldCopy): boolean {
  return canonical(a) === canonical(b);
}

function canonical(held: HeldCopy): string {
  return JSON.stringify(SYNC_TABLES.map((name) => {
    const table = held[name];
    return table === undefined ? null : [table.check, Object.entries(table.pieces).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))];
  }));
}
