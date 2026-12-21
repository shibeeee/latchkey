# Latchkey connector

Lets Claude (Claude Code, Claude Desktop, or any MCP client) use your own Firefox: open tabs, read pages, click and type, with your sign-ins. It is the small program on the Claude side of the **Latchkey** add-on, and it does nothing without the add-on.

Everything stays on your computer. Firefox starts a small helper only for the add-on, and Claude talks to it through a private file in your user folder. There is no port to open and nothing to copy or paste.

## Set up

1. Install the **Latchkey** add-on in Firefox.
2. Run this in the Latchkey folder:

   ```
   node connector/dist/index.js install
   ```

3. Add the MCP server it prints to your Claude app, and restart the app. The toolbar popup then says **Connected**.

You need [Node.js](https://nodejs.org) 18 or newer. If Firefox is already open, the add-on reconnects to the new helper by itself within a few seconds.

The install command copies the helper into your user folder and tells Firefox about it. On macOS and Linux it also adds a `latchkey` server to Claude Code; on Windows it prints the command. It stops without changing anything if that name is already taken by something else. Run it again any time to update; it is safe to repeat. Use `--no-claude` to skip the Claude Code step.

### Which browsers

Firefox, plus the Firefox-based browsers Zen, LibreWolf, Floorp and Waterfox when their profile folder exists on your computer (the install summary says "Set up for: ..."). Snap and Flatpak builds of Firefox are not supported yet, because they can't see the helper in your user folder.

### Local folders

Pages opened from an approved local folder are served by the helper and can read any of your approved folders, not only their own. Approve only folders you are happy to expose to those pages. The add-on refuses your home folder and filesystem roots.

Uploading files from these folders to websites (`file_upload`) is a separate switch in the add-on's Options page, "Allow Claude to upload files from these folders", and is off by default.

### Claude Desktop or another MCP client

The install command prints the exact settings for your computer. They look like this:

```json
{
  "mcpServers": {
    "latchkey": {
      "command": "/path/to/node",
      "args": ["/path/to/latchkey/app/dist/index.js"]
    }
  }
}
```

## Tools

| Tool | What it does |
| --- | --- |
| `connection_status` | Versions of the connector and add-on, and what to fix if they don't match. |
| `tabs_list`, `tab_open`, `tab_select`, `tab_close`, `navigate` | Find, open, switch, close tabs and load addresses. |
| `screenshot` | PNG of the visible page. Pixels equal CSS pixels, so coordinates can be used for `click`. |
| `zoom` | PNG of a region of the visible page (x, y, width, height, optional scale), for small text. |
| `read_page`, `get_page_text`, `find` | Page structure with element refs, visible text, and element search. |
| `click`, `hover`, `drag` | Pointer input by ref or x,y. `hover` opens menus; `drag` handles pointer-based and HTML5 drag and drop. |
| `type`, `key`, `form_input`, `scroll` | Keyboard input, selects and checkboxes, scrolling. Password and payment fields are refused, and masked whenever a page is read. |
| `read_console_messages` | The page's console output and uncaught errors since it loaded (filter by level or text), with obvious secrets redacted. While Claude works in a tab, pop-up dialogs (alert, confirm, prompt) are answered for it, as set in the add-on's Options, and reported in the next result. |
| `read_network_requests` | The tab's requests since the page started loading (method, status, type, duration, address; filter by text, type, method or status), at most 500 per tab. Only addresses are kept, with secrets in them redacted; never headers or bodies. |
| `file_upload` | Put files from an approved local folder into a page's file input (by ref), as if you had picked them. Anything outside the approved folders is refused. |
| `resize_window` | Resize the Firefox window that holds a tab; reports the real window and viewport size. |
| `open_local` | Open a file from a folder you approved. |
| `wait` | Wait up to 10 seconds. |
| `batch` | Run up to 20 of the tools above in order, stopping at the first error (at most 4 screenshot or zoom steps, 60 s of wait). All steps are checked before any runs; steps stay on one tab unless one opens, selects or navigates, and input steps stop if the site changes. |

Input tools stop with an error if the tab moves to another site while the cursor is on its way, so nothing lands on a page Claude did not choose.

## Uninstall

```
node connector/dist/index.js uninstall
```

This removes the helper and its Firefox registration, and only its own Claude Code entry (on Windows it prints the command). Then remove the add-on from Firefox.

## Troubleshooting

- **`node` isn't found, or it complains about the Node version.** Install Node.js 18 or newer from nodejs.org, then run the install command again.
- **The toolbar icon shows an exclamation mark.** Run the install command again, then open the toolbar popup. Make sure the add-on is enabled. Ask Claude to run `connection_status`; it explains what is missing.
- **Claude says Firefox isn't connected.** Firefox must be open with the add-on switched on. Claude can be started before or after Firefox.
- **Claude doesn't list any Firefox tools.** Restart Claude after installing.
- **Moved Node.js or changed its version.** Run the install command again so the helper points at the new one.

## Not affiliated

This is an unofficial personal fork of [Claude for Firefox](https://github.com/d7omdev/claude-for-firefox) by d7om. It is not affiliated with, endorsed by, or sponsored by Anthropic or Mozilla. "Claude" and "Firefox" are trademarks of their owners.

The original is based on [Firefox MCP Connect](https://github.com/thriftshoppin/claude-firefox-bridge) by thriftshoppin, used under the MIT license.

## License

MIT
