// dist/lib/config.js sits two levels below package.json, both in the npm package and in the installed app copy.
const { version } = require("../../package.json") as { version: string };

export const VERSION = version;
export const HOST_NAME = "latchkey_helper";
export const MCP_NAME = "latchkey"; // the server's name in Claude's settings
export const EXTENSION_ID = "latchkey@personal.local";
export const log = (...a: unknown[]): void => void process.stderr.write(`[latchkey] ${a.join(" ")}\n`);

export const MAX_LINE = 16 * 1024 * 1024;
