// Argv parsing for driggsby sync: --watch and --json. Same help routing,
// "--" handling, and exit codes as listen.
import { helpCommand, type ParsedCommand, unexpectedArgument, unexpectedFlagValue } from "./args-shared.ts";
import { SYNC_HELP } from "./help.ts";

const SYNC_USAGE = "Usage: npx driggsby@latest sync [--watch] [--json]";
const SWITCHES = ["--watch", "--json"] as const;

export function parseSync(argv: string[]): ParsedCommand {
  let watch = false;
  let json = false;
  let optionsEnded = false;
  for (const token of argv) {
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && (token === "-h" || token === "--help")) {
      return helpCommand(SYNC_HELP);
    }
    if (!optionsEnded && token === "--watch") {
      watch = true;
      continue;
    }
    if (!optionsEnded && token === "--json") {
      json = true;
      continue;
    }
    const valued = optionsEnded ? undefined : SWITCHES.find((flag) => token.startsWith(`${flag}=`));
    if (valued !== undefined) {
      throw unexpectedFlagValue(valued, token.slice(valued.length + 1), SYNC_USAGE);
    }
    throw unexpectedArgument(token, SYNC_USAGE);
  }
  return { kind: "sync", watch, json };
}
