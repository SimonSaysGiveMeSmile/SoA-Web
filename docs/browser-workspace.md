# Web tabs

Choose **+ → Web** on the desktop dashboard and enter an address. The **+**
button stays visible even when the toolbar is collapsed. Each page has a globe
and its own close button in the terminal tab strip. Select a terminal to return
to your CLI or Chat view. Use **+ → Web** again for another page.

- The address field navigates the current tab. Opening a URL already on the
  strip selects the existing page. Switching tabs preserves page state and drafts.
- In a paired dashboard **+ → Localhost** and port links open the connected
  computer’s local preview. The tab finder includes web pages. When the strip
  has focus, arrows and number keys select tabs in display order.
- Closing a web tab leaves terminal sessions and companion windows running.
  Web pages are local to this browser and sit after the terminal tabs. They
  stay out of terminal sorting, archiving, broadcasts, and server snapshots.
- Up to 16 saved pages return on dashboard reload and load when selected.
  Blank tabs and unsent drafts only last until you close the page or reload.
- Choose **ChatGPT**, **Claude** or **Gemini** on a new web tab. On a paired
  computer with the chat helper installed, the live site opens inside SoA.
  Sign in directly with the provider on first use. Switching to a terminal
  pauses the stream and keeps your draft. Close the tab to end that page.
- **←** goes back within a chat, **↻** reloads it, and **↗** is optional.
  Use **↗** for file uploads, native media, or a sign-in method that requires
  a different browser. That window has its own login. A sandbox without a
  paired computer also offers **↗**.
- In the paired dashboard, **⋯** opens Camera, Voice controls and the quick
  light/dark switch on themes that support it. A green dot on **⋯** indicates
  that voice or dictation is enabled. Camera sends to the named terminal.

Saved tabs use the existing `soa_web_pages:v1:<backend-origin>` browser storage
key, with a separate sandbox collection. Pairing and login parameters are
stripped from bookmarks. Local previews use the existing authenticated
`/preview/<port>/` route. External sites receive neither pairing nor unlock
credentials from SoA.

## Private chat browser

The optional Mac helper runs a separate Chrome profile on the connected computer.
The dashboard receives a live image and forwards your clicks, scrolling and
typing to that browser. Only use it on a computer you trust. Chrome may show a
minimized window in the Dock. Credentials stay in that Chrome profile under
the SoA state directory (`chat-profiles/`). Each dashboard browser stores a
random profile key per backend, separate from saved pages. Clearing site data
or changing dashboard origin starts a new profile. Sign out on the provider's
site before sharing access to your dashboard. Closing a tab keeps the sign-in.

The helper listens on loopback port 6091. The paired dashboard gets a short-lived,
single-use ticket through the authenticated preview proxy. Browser control uses
an inherited pipe. The agent monitor and its command API have no access to
these tabs. The helper accepts the three chat providers and their sign-in
hosts, and never proxies arbitrary external sites or changes framing policies.
A dropped connection has 90 seconds to rejoin its live page. A dashboard reload
opens fresh pages. There is no database migration or daemon restart.

For a standard local installation with Google Chrome, from the repository root,
install the helper once for the signed-in Mac user.

```sh
cp deploy/launchd/com.soa-web.chat-browser.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.soa-web.chat-browser.plist
```

For development, set `SOA_WEB_STATE_DIR` and `SOA_WEB_PORT` to match the
daemon, then run `node scripts/soa-chat-browser` in the same account.
Defaults support the production dashboard and loopback daemon origins. Only
add trusted dashboard origins to `SOA_WEB_ALLOWED_ORIGINS`. Do not publish
or forward the helper port. To stop the helper, use
`launchctl bootout "gui/$(id -u)/com.soa-web.chat-browser"` and remove its
LaunchAgent plist. This leaves the Chrome profile data intact.

Run `node --test server/test/browserWorkspace.test.js server/test/chatBrowser.test.js server/test/chatService.test.js`
and `node tools/check_browser_workspace.cjs` with Playwright and Chromium.
Set `SOA_BROWSER_EXECUTABLE` to use a locally installed Chrome.
