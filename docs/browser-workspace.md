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
- ChatGPT, Claude and Gemini require separate browser windows. Select **Open ↗**
  on their tabs. Browser isolation can prevent an existing window from being
  focused again. For any other site that blocks framing, use **↗**.
- In the paired dashboard, **⋯** opens Camera, Voice controls and the quick
  light/dark switch on themes that support it. A green dot on **⋯** indicates
  that voice or dictation is enabled. Camera sends to the named terminal.

Saved tabs use the existing `soa_web_pages:v1:<backend-origin>` browser storage
key, with a separate sandbox collection. Pairing and login parameters are
stripped from bookmarks. Local previews use the existing authenticated
`/preview/<port>/` route. External sites receive neither pairing nor unlock
credentials from SoA.

This is a static dashboard change. Reload the dashboard to update it.
No daemon restart or database migration is needed.

Run `node --test server/test/browserWorkspace.test.js server/test/cameraCapture.test.js`
and `node tools/check_browser_workspace.cjs` with Playwright and Chromium.
Set `SOA_BROWSER_EXECUTABLE` to use a locally installed Chrome.
