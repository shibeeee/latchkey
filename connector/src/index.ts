#!/usr/bin/env node
import { VERSION } from "./lib/config";

const HELP = `Latchkey ${VERSION} (unofficial fork of Claude for Firefox)

Usage:
  node connector/dist/index.js install [--no-claude]    Set everything up (then restart Claude)
  node connector/dist/index.js uninstall [--no-claude]  Remove it again
  ... mcp                                               MCP server (what Claude runs; also the default)
  ... host                                              Helper that Firefox starts (not for you to run)
  --help, --version
`;

function startMcp(): void {
  // stdout carries only MCP messages; anything that would print there goes to stderr instead.
  console.log = console.error;
  console.info = console.error;
  const { link } = require("./lib/link") as typeof import("./lib/link");
  (require("./lib/mcp") as typeof import("./lib/mcp")).serveStdio(link);
  process.stdin.on("end", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

function main(argv: string[]): void | Promise<void> {
  const [cmd = "mcp", ...rest] = argv;
  const opts = { claude: !rest.includes("--no-claude") };
  switch (cmd) {
    case "mcp": return startMcp();
    case "host": console.log = console.error; return (require("./lib/host") as typeof import("./lib/host")).runHost();
    case "install": return (require("./lib/install") as typeof import("./lib/install")).install(opts);
    case "uninstall": return (require("./lib/install") as typeof import("./lib/install")).uninstall(opts);
    case "--version": case "-v": process.stdout.write(`${VERSION}\n`); return;
    case "--help": case "-h": process.stdout.write(HELP); return;
    default:
      process.stderr.write(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exitCode = 2;
  }
}

main(process.argv.slice(2));
