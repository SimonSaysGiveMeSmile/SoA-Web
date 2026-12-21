# Web workspace

Desktop **WEB** opens saved web pages beside the active CLI or CHAT view.
**+ TAB → Web workspace** opens the same panel; localhost previews and monitor
port buttons add to it instead of creating disposable modals.

- Enter a URL or local port. Each target gets its own tab. Hide the panel with
  **×**, then reopen with **WEB**: page DOM, input and navigation remain intact.
- **⤢** expands the page; click again to return to the split with the terminal.
  Narrow screens stack the terminal and web panel vertically.
- Closing a web tab removes only that page. It never closes a CLI session or
  the user's real browser window. Saved URLs and selected tab survive reload;
  iframe memory survives hiding/switching, not a dashboard reload.
- ChatGPT, Claude and Gemini disallow ordinary web-page framing. Their saved
  tabs show **Open … ↗**, which opens a companion browser window instead of
  displaying an unusable iframe. It focuses an existing window when browser
  isolation rules allow that. Existing browser login cookies apply. This
  is not a native embedded browser and does not bypass a site's frame policy.
  Browser isolation policies can require a new companion even without a reload.
- Generic external pages offer **Open window ↗** if a site blocks framing.

URLs are stored on this browser under `soa_web_pages:v1:<backend-origin>` so a
Mac and VM have separate collections. Pairing/login query parameters are
removed from bookmarks. Local ports use the connected backend's existing
`/preview/<port>/` route with its token **and password unlock**; neither is
attached to external agent websites. No new proxy, remote access route, public
VM URL, browser process, or server dependency is introduced.

This change is static client code. Reload the dashboard to load it; no Mac or
VM daemon restart is needed.

Verification: `node --test server/test/browserWorkspace.test.js
server/test/previewAuth.test.js server/test/previewCredentials.test.js`.
