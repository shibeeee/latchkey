// dist/lib/config.js sits two levels below package.json, both in the npm package and in the installed app copy.
const { version } = require("../../package.json") as { version: string };

export const VERSION = version;
export const HOST_NAME = "claude_for_firefox";
export const MCP_NAME = "latchkey"; // the server's name in Claude's settings
export const EXTENSION_ID = "claude-for-firefox@d7om.dev";
export const log = (...a: unknown[]): void => void process.stderr.write(`[claude-for-firefox] ${a.join(" ")}\n`);

export const MAX_LINE = 16 * 1024 * 1024;
