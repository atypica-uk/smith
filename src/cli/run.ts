import { VERSION } from "../version.js";

/** Output sinks used by the command-line entry point. */
export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

const HELP_TEXT = `Smith — engineering task agent built on Foundry

Usage:
  smith [options]

Options:
  -h, --help     Show this help
  -v, --version  Show the Smith version
`;

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/**
 * Runs the Smith command-line interface and returns the process exit code.
 *
 * P0.1 exposes only the help/version scaffold; task and session commands are
 * added by later slices.
 */
export function runCli(argv: readonly string[], io: CliIO = defaultIO): number {
  if (argv.length === 0) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (argv.length === 1) {
    const arg = argv[0];
    if (arg === "-h" || arg === "--help") {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (arg === "-v" || arg === "--version") {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
  }

  io.stderr(`Unknown command: ${argv.join(" ")}\nRun "smith --help" for usage.\n`);
  return 1;
}
