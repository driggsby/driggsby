// What the copy's file says about itself, and how SQLite's failures read,
// shared by opening the copy (sync-store.ts) and updating it
// (sync-copy.ts).
import { CliError } from "../cli-error.ts";

// Bump when the CLI changes how it writes the file: an older copy is then
// rebuilt from a full answer. 2: a tag per month of rows.
export const FILE_FORMAT = 2;

export const NEWER_MESSAGE = "This copy was written by a newer version of driggsby. Run the latest version:\n  npx driggsby@latest sync";
export const DAMAGED_MESSAGE =
  "The copy at ~/.driggsby/driggsby.db is damaged, so sync can't update it. Stop any running sync --watch, move the file away (or delete it), then run sync again for a fresh one:\n  npx driggsby@latest sync";

// Another sync (a watch, a second run) is writing the copy.
export class StoreBusy extends Error {}

// SQLite's primary result codes; node:sqlite reports extended ones, whose
// low byte is the primary.
const SQLITE_BUSY = 5;
export const SQLITE_CORRUPT = 11;

export function errcode(error: unknown): number | null {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number" ? error.errcode & 0xff : null;
}

// SQLITE_BUSY and its extended codes (recovery, snapshot, timeout).
export function isBusy(error: unknown): boolean {
  return errcode(error) === SQLITE_BUSY;
}

// What a failure while updating the copy reads as.
export function updateFailure(error: unknown): unknown {
  if (errcode(error) === SQLITE_CORRUPT) return new CliError(DAMAGED_MESSAGE, 1);
  return isBusy(error) ? new StoreBusy() : error;
}
