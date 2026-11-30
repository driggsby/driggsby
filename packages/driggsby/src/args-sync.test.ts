import assert from "node:assert/strict";
import { test } from "node:test";

import { parseArgv } from "./args.ts";
import { CliError } from "./cli-error.ts";
import { ROOT_HELP, SYNC_HELP } from "./help.ts";

test("sync takes --watch and --json", () => {
  assert.deepEqual(parseArgv(["sync"]), { kind: "sync", watch: false, json: false });
  assert.deepEqual(parseArgv(["sync", "--watch"]), { kind: "sync", watch: true, json: false });
  assert.deepEqual(parseArgv(["sync", "--json"]), { kind: "sync", watch: false, json: true });
  assert.deepEqual(parseArgv(["sync", "--json", "--watch"]), { kind: "sync", watch: true, json: true });
});

test("sync --help prints its help on stdout, and the root help lists it", () => {
  assert.deepEqual(parseArgv(["sync", "--help"]), { kind: "print-help", text: SYNC_HELP, stream: "stdout", exitCode: 0 });
  assert.deepEqual(parseArgv(["sync", "-h"]), { kind: "print-help", text: SYNC_HELP, stream: "stdout", exitCode: 0 });
  assert.match(ROOT_HELP, /^ {2}sync {6}\S/m);
  assert.match(ROOT_HELP, /npx driggsby@latest sync\n/);
  assert.match(SYNC_HELP, /~\/\.driggsby\/driggsby\.db/);
});

// The copy's place is fixed: --out is refused like any other unknown flag.
test("sync refuses --out, values on switches, and anything else, with exit code 2", () => {
  for (const argv of [
    ["sync", "--out", "money.db"],
    ["sync", "--out=money.db"],
    ["sync", "--watch=yes"],
    ["sync", "--json=1"],
    ["sync", "--follow"],
    ["sync", "extra"],
    ["sync", "--", "--watch"],
  ]) {
    assert.throws(
      () => parseArgv(argv),
      (error: unknown) => error instanceof CliError && error.exitCode === 2 && error.message.includes("Usage: npx driggsby@latest sync [--watch] [--json]"),
      argv.join(" "),
    );
  }
});
