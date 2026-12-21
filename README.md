# Latchkey

Lets Claude use your own Firefox, one approved site at a time.

> [!NOTE]
> **Latchkey isn't in the Firefox add-on store yet.** Mozilla is still reviewing the listing. For now, you can install it from the files here. Once it's approved, the store link will be added here.

<a href="https://github.com/shibeeee/latchkey/releases/download/v1.9.0/latchkey-1.9.0.xpi"><img src="docs/get-addon.svg" alt="1. Get the add-on"></a>&nbsp;
<a href="https://github.com/shibeeee/latchkey/releases/download/v1.9.0/latchkey-helper-1.9.0.zip"><img src="docs/get-helper.svg" alt="2. Get the helper"></a>

You need both. Then follow the [install steps](#install).

**Unofficial.** Latchkey is a personal, hardened fork of [Claude for Firefox](https://github.com/d7omdev/claude-for-firefox) by d7om (version 1.9.0, commit `e805a02`). It isn't affiliated with or endorsed by Anthropic, Mozilla or the original author. It's shared as is, with no promise of support.

![Latchkey asking before Claude uses a site](docs/ask.png)

> **Before you use it:** Claude acts in your real Firefox, with your sign-ins. A web page can try to trick an AI into doing something you didn't ask for. Allow only the sites a task needs, and keep an eye on it.

## What's different from the original

- **Reading asks too.** Claude needs your OK before it reads a page, not only before it acts. Until then it sees only the tab's site, never its title or full address.
- **No free pass for Claude's own tabs.** They ask once per site, and again for every new site, including after a redirect, a link or a pop-up.
- **Sensitive fields stay hidden.** Passwords, payment details and one-time codes are masked in page text and search, and painted over in screenshots.
- **The installer keeps its hands off.** It stops if its name is already taken, and uninstall removes only what it created.
- **Its own identity.** It has separate names, folders and settings, so it can sit next to the original.

## Permission

| Tab | One OK covers | Until |
|---|---|---|
| You opened it | Reading and acting in that tab | The tab moves to another site |
| Claude opened it | Reading and acting on that site in all of Claude's tabs | Firefox closes |

A site is the scheme, host and port. Approvals are kept in memory only. The toolbar popup lists them, each with **Revoke**. If you say no, don't answer within a minute, or the page can't be identified, Claude is refused.

If you'd rather not be asked every time, turn on **Don't ask for sites Claude opens itself** in the settings. Claude can then use a site as soon as it opens it by address, in its own tabs only. Redirects, links, pop-ups and your own tabs still ask, and a site you refused or revoked stays that way until you allow it. It's off by default, because a web page could trick Claude into opening a site where you're signed in.

Claude can load pages in its own tabs, and close those tabs, without asking. **Stop** freezes Claude everywhere until you press **Resume**.

<img src="docs/popup.png" width="330" alt="The toolbar popup: connection status, allowed sites with Revoke, and Stop Claude">

## Install

*Not in the Firefox add-on store yet, so these steps use the files from this page. They'll be updated once Mozilla approves the listing.*

You need Firefox 140 or newer, [Node.js](https://nodejs.org) 18 or newer, and a Claude app that runs MCP servers on your computer, such as Claude Desktop or Claude Code.

1. Download the [add-on](https://github.com/shibeeee/latchkey/releases/download/v1.9.0/latchkey-1.9.0.xpi) (signed by Mozilla) and the [helper](https://github.com/shibeeee/latchkey/releases/download/v1.9.0/latchkey-helper-1.9.0.zip). All versions are under [Releases](https://github.com/shibeeee/latchkey/releases).
2. Open the downloaded `latchkey-1.9.0.xpi` in Firefox and choose **Add**.
3. Unzip the helper, open a terminal in that folder and run `node connector/dist/index.js install`. It lists what it set up.
4. Add the `latchkey` MCP server to your Claude app, using the command or settings that step 3 prints. On macOS and Linux it's added to Claude Code for you.
5. Restart your Claude app. The toolbar popup should say **Connected**.

Firefox doesn't update this add-on by itself. To update, repeat steps 1 to 3 with the newer files.

Latchkey is developed and tested on Windows 11. The macOS and Linux code comes from the original and hasn't been tried in this fork.

## Uninstall

1. In the helper folder, run `node connector/dist/index.js uninstall`.
2. If it prints a `claude mcp remove latchkey` command, run it. In other apps, delete the `latchkey` entry from the MCP settings.
3. Remove the add-on in `about:addons`.

## Build it yourself

Needs [Bun](https://bun.sh) and [Node.js](https://nodejs.org) 18 or newer.

```
bun install --ignore-scripts
bun run check      # typecheck, build, tests, web-ext lint
# The add-on alone, exactly as packaged (made with Bun 1.5.0 on Windows 11, x64):
bun run --filter latchkey-addon build    # writes extension/build
```

To try your own build, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and pick `extension/build/manifest.json`. Firefox removes temporary add-ons when it closes. The helper installs from this folder with the same command as above.

## What can't be hidden

Masking works on form fields. It can't recognise card numbers or codes that a page shows as ordinary text, draws on a canvas, puts in an image or PDF, logs to the console, or collects in a field with nothing to identify it. A page could also draw over the on-page permission prompt; the toolbar popup is the place to check what is really being asked.

## How it works

```
Claude ── MCP (stdio) ──▶ helper ── private local socket ──▶ helper ── native messaging ──▶ add-on
         (started by Claude)                      (started by Firefox)
```

- `extension/` is the add-on (Manifest V2, TypeScript).
- `connector/` is the helper: MCP server, native messaging host and installer. It has no runtime dependencies. See [its README](connector/README.md) for the tools.

There is no server, account or tracking. What Claude reads goes to your own Claude app.

## Credits and license

[MIT](LICENSE). Based on Claude for Firefox by d7om, which started from [Firefox MCP Connect](https://github.com/thriftshoppin/claude-firefox-bridge) by thriftshoppin and took ideas from [claude-in-firefox](https://github.com/llyfn/claude-in-firefox) by Taeyun Eom. See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). "Claude" and "Firefox" are trademarks of their owners.
