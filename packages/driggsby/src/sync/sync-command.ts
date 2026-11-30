// driggsby sync: bring ~/.driggsby/driggsby.db, the local SQLite copy of
// the person's Driggsby data, up to date once, or (with --watch) once a
// minute until stopped. Each check sends the tags the copy holds and writes
// only the tables that changed, all at once. Plain output is for a person
// or an agent reading the terminal; with --json, stdout carries only one
// JSON object per result and status lines go to stderr.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { apiBaseUrl } from "../api/base-url.ts";
import { CliError } from "../cli-error.ts";
import { type CredentialEnvironment, defaultCredentialEnvironment } from "../credentials/store.ts";
import { type DeploySession, deployFailure, requireDeploySession } from "../deploy/api-session.ts";
import { requestSync } from "./sync-client.ts";
import {
  busy,
  changeLines,
  COPY_MOVED,
  GIT_WARNING,
  isoSeconds,
  jsonLine,
  needsPro,
  nodeTooOld,
  offline,
  PRO_ENDED,
  STORE_BUSY,
  summary,
  WATCH_BUSY,
  WATCH_OFFLINE,
  WATCH_RECOVERED,
  WATCH_STARTED,
  WATCH_STORE_BUSY,
} from "./sync-output.ts";
import { type ApplyResult, openStore, sqliteSupported, StoreBusy, type SyncStore } from "./sync-store.ts";

export interface SyncOptions {
  watch: boolean;
  json: boolean;
}

export interface SyncIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

export interface SyncRuntime {
  // Waits between checks. Tests replace it so they never sleep.
  sleep: (milliseconds: number) => Promise<void>;
  now: () => Date;
  nodeVersion: string;
  // Tests stop a watch after this many checks; a real one never stops.
  maxChecks?: number;
}

export const CHECK_INTERVAL_MS = 60_000;
const RETRY_COMMAND = "npx driggsby@latest sync";

type Outcome =
  | { kind: "applied"; result: ApplyResult; checkedAt: string }
  | { kind: "needs-pro"; message: string }
  | { kind: "limited"; message: string }
  | { kind: "busy" }
  | { kind: "offline" }
  | { kind: "store-busy" };
type Trouble = Exclude<Outcome, { kind: "applied" | "needs-pro" }>;

function defaultIo(): SyncIo {
  // Piped into something that stops reading (head -1): end quietly.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      process.exit(0);
    }
    throw error;
  });
  return { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) };
}

function defaultRuntime(): SyncRuntime {
  return {
    sleep: async (milliseconds) => {
      await new Promise((resolveSleep) => {
        setTimeout(resolveSleep, milliseconds);
      });
    },
    now: () => new Date(),
    nodeVersion: process.versions.node,
  };
}

export async function runSync(
  options: SyncOptions,
  environment: CredentialEnvironment = defaultCredentialEnvironment(),
  io: SyncIo = defaultIo(),
  runtime: SyncRuntime = defaultRuntime(),
): Promise<number> {
  if (!sqliteSupported(runtime.nodeVersion)) {
    throw new CliError(nodeTooOld(runtime.nodeVersion), 1);
  }
  try {
    // Signed in before anything is made on disk.
    const session = await requireDeploySession(environment);
    const store = await openStore(environment.homeDirectory).catch((error: unknown) => {
      throw error instanceof StoreBusy ? new CliError(STORE_BUSY, 1) : error;
    });
    try {
      if (insideGitRepository(store.path)) {
        io.err(GIT_WARNING);
      }
      const first = await check(store, session, runtime);
      if (first.kind === "applied") {
        io.out(options.json ? jsonLine(store.path, first.result, first.checkedAt) : summary(store.path, first.result, first.checkedAt, environment.platform));
        if (options.watch) {
          await watch({ store, session, options, io, runtime, platform: environment.platform, firstTrouble: null });
        }
        return 0;
      }
      if (first.kind === "needs-pro") {
        throw new CliError(needsPro(first.message, store.hasCopy ? store.path : null), 1);
      }
      // A watch rides out a passing failure, even on its first check.
      if (!options.watch) {
        throw new CliError(failure(first, store.hasCopy), 1);
      }
      await watch({ store, session, options, io, runtime, platform: environment.platform, firstTrouble: first });
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    throw deployFailure(error, apiBaseUrl(environment.env), RETRY_COMMAND);
  }
}

async function check(store: SyncStore, session: DeploySession, runtime: SyncRuntime): Promise<Outcome> {
  const held = store.heldTags();
  const answer = await requestSync(session, held);
  if (answer.kind !== "ok") {
    return answer;
  }
  const checkedAt = isoSeconds(runtime.now());
  try {
    return { kind: "applied", result: store.apply(answer, checkedAt, held), checkedAt };
  } catch (error) {
    if (error instanceof StoreBusy) {
      return { kind: "store-busy" };
    }
    throw error;
  }
}

function failure(trouble: Trouble, hasCopy: boolean): string {
  switch (trouble.kind) {
    case "limited":
      return trouble.message;
    case "busy":
      return busy(hasCopy);
    case "offline":
      return offline(hasCopy);
    case "store-busy":
      return STORE_BUSY;
  }
}

// The hourly limit is said once in Driggsby's words; the watch keeps
// checking each minute, and a check that needs no new rows still passes.
function troubleLine(trouble: Trouble): string {
  switch (trouble.kind) {
    case "limited":
      return `${trouble.message}\n`;
    case "busy":
      return WATCH_BUSY;
    case "offline":
      return WATCH_OFFLINE;
    case "store-busy":
      return WATCH_STORE_BUSY;
  }
}

interface Watch {
  store: SyncStore;
  session: DeploySession;
  options: SyncOptions;
  io: SyncIo;
  runtime: SyncRuntime;
  platform: NodeJS.Platform;
  // The first check's trouble, when it had any: the copy's summary then
  // prints on the first check that succeeds.
  firstTrouble: Trouble | null;
}

async function watch(w: Watch): Promise<void> {
  const say = w.options.json ? w.io.err : w.io.out;
  say(WATCH_STARTED);
  let trouble = w.firstTrouble === null ? null : troubleLine(w.firstTrouble);
  let summarized = trouble === null;
  if (trouble !== null) say(trouble);
  for (let checks = 0; w.runtime.maxChecks === undefined || checks < w.runtime.maxChecks; checks += 1) {
    await w.runtime.sleep(CHECK_INTERVAL_MS);
    // Moved or deleted (an agent starting over, say): stop rather than keep
    // updating a file no one can find.
    if (!w.store.stillAtPath()) {
      throw new CliError(COPY_MOVED, 1);
    }
    const outcome = await check(w.store, w.session, w.runtime);
    if (outcome.kind === "needs-pro") {
      say(PRO_ENDED);
      throw new CliError(needsPro(outcome.message, w.store.hasCopy ? w.store.path : null), 1);
    }
    if (outcome.kind !== "applied") {
      const line = troubleLine(outcome);
      if (trouble !== line) {
        say(line);
        trouble = line;
      }
      continue;
    }
    if (trouble !== null) {
      say(WATCH_RECOVERED);
      trouble = null;
    }
    if (w.options.json) {
      if (!summarized || outcome.result.changed.length > 0) w.io.out(jsonLine(w.store.path, outcome.result, outcome.checkedAt));
    } else {
      w.io.out(summarized ? changeLines(outcome.result, outcome.checkedAt) : summary(w.store.path, outcome.result, outcome.checkedAt, w.platform));
    }
    summarized = true;
  }
}

// Whether the copy's folder, as named or after any link, sits inside a git
// repository (a home folder kept in git, say).
function insideGitRepository(path: string): boolean {
  const folders = [dirname(path)];
  try {
    folders.push(realpathSync(dirname(path)));
  } catch {
    // Nothing more to look at.
  }
  return folders.some((start) => {
    for (let folder = start; ; folder = dirname(folder)) {
      if (existsSync(join(folder, ".git"))) return true;
      if (dirname(folder) === folder) return false;
    }
  });
}
