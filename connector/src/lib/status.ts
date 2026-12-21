import { VERSION } from "./config";
import { NOT_CONNECTED, STOPPED } from "./messages";
import { sameMajorMinor } from "./util";
import type { Forwarder } from "./link";

export async function connectionStatus(link: Forwarder) {
  let host: { addon_version?: string; stopped?: boolean; ask_before_acting?: boolean };
  try {
    host = (await link.forward("connection_status", {})) as { addon_version?: string; stopped?: boolean; ask_before_acting?: boolean };
  } catch (e) {
    return { bridge_version: VERSION, connected: false, addon_version: null, addon_up_to_date: null, stopped: false, ask_before_acting: false, advice: (e as Error).message || NOT_CONNECTED };
  }
  const addonVersion = host.addon_version || "unknown";
  const matches = sameMajorMinor(addonVersion, VERSION);
  const stopped = host.stopped === true;
  const advice = stopped ? STOPPED : matches
    ? "Everything is working."
    : `The Firefox add-on is version ${addonVersion} but this connector is ${VERSION}. Things may not work until both are the same version. ` +
      "In the Latchkey folder, build it, run `node connector/dist/index.js install`, load the add-on again from about:debugging, and restart Claude.";
  return { bridge_version: VERSION, connected: true, addon_version: addonVersion, addon_up_to_date: matches, stopped, ask_before_acting: host.ask_before_acting === true, advice };
}
