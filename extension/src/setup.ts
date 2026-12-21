export const INSTALL_COMMAND = "node connector/dist/index.js install";
export const INSTALL_PROMPT = `Install the Latchkey helper for me: in the Latchkey folder, run ${INSTALL_COMMAND}, add the MCP server it prints, then tell me to restart you.`;

export type HostProblem = "" | "missing" | "lost" | "failed";

export const HELPER_HINTS: Record<Exclude<HostProblem, "">, string> = {
  missing: "The helper isn't installed yet. Run the install command below.",
  lost: "Firefox lost the helper. Run the install command again.",
  failed: "The helper stopped right away. Run the install command again.",
};

export interface BridgeStatus {
  enabled: boolean;
  connected: boolean;
  problem: HostProblem;
  lastError: string;
  stopped: boolean;
}

export interface AuditEntry {
  time: string;
  cmd: string;
  url: string;
  summary: string;
}

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
