# Web tabs

Open [the web app](https://www.s0a.app) and choose **+ → Web**. Enter an address or choose a chat provider. The **+**
button stays visible even when the toolbar is collapsed. Each page has a globe
and its own close button in the terminal tab strip. Select a terminal to return
to your CLI or Chat view. Use **+ → Web** again for another page.

- Choose **+ → Web → ChatGPT** again to open a second chat. The same works
  for Claude and Gemini. Each tab has its own conversation and draft. New tabs
  share your sign-in and get a number until a chat title or custom name appears.
- The address field navigates the current tab. For ordinary web pages and
  local previews, opening the same address selects the existing tab.
- In the web app, streamed ChatGPT, Claude and Gemini tabs follow the
  conversation title when the site provides one. The tab finder can search
  for that title, the provider or your own label.
- Double-click, right-click or long-press a Web tab to rename it. You can also
  press **F2** on a focused tab or choose **Rename** in the tab finder.
  Select **Automatic** or save an empty name to resume following the page.
  Custom names stay in this browser with saved tabs. Automatic titles stay
  in memory and never change the conversation name at the provider.
- In a paired dashboard **+ → Localhost** and port links open the connected
  computer’s local preview. The tab finder includes web pages. When the strip
  has focus, arrows and number keys select tabs in display order.
- Closing a web tab leaves terminal sessions and companion windows running.
  Web pages are local to this browser and sit after the terminal tabs. They
  stay out of terminal sorting, archiving, broadcasts, and server snapshots.
- Up to 16 saved Web tabs return on dashboard reload, including chats with the
  same starting address. They reopen the saved address when selected. Switching
  tabs keeps your draft. Closing a tab or reloading the dashboard can discard it.
- **ChatGPT**, **Claude** and **Gemini** stream from your paired computer
  in the web app. No SoA Desktop installation is needed. Switching to a
  terminal pauses the stream and keeps your draft. Closing the tab ends the page.
- On high-density displays, text sharpens automatically when scrolling and
  typing stop. The paired browser uses up to 2× resolution within a five-megapixel
  budget. During movement it sends smaller frames and skips outdated images
  when a connection falls behind. The page layout and click positions stay fixed.
  Streamed sites use their reduced-motion setting where available. This leaves
  your regular browser settings and the YouTube player unchanged.
- For Google, follow the [Chrome sign-in prompt](#sign-in-from-the-browser-dashboard-on-the-mac).
  If you see **Bad Request**, choose
  **Start again** on a sign-in page or **Home** on the chat site. This opens
  the provider's homepage in the same tab and keeps the profile. Unsent
  text in that tab is lost. Switching tabs leaves drafts intact.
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

## YouTube in the web app

Choose **+ → Web → YouTube**, type `youtube` in the address bar or enter a
search such as `yt jazz piano`. Browsing and search use the paired computer's
browser helper. Its YouTube profile is separate from chat and muted on the host.
Selecting a video opens YouTube's player in the Web tab. Press Play to watch
on this device, then use **←** to return to the results.
The hidden results page pauses during playback, and fullscreen video pauses
sidebar polling. YouTube controls video quality separately. Use the player's
**Settings → Quality** menu to pick an available resolution.

Pasting a watch, Shorts, live, embed or `youtu.be` video link works without
a paired browser. Start times such as `?t=1m15s` are preserved. The
[embedded player](https://developers.google.com/youtube/player_parameters)
uses a separate frame on youtube-nocookie.com. It receives the dashboard
origin and the video ID, with an optional start time. Some videos
[disable embedded playback](https://developers.google.com/youtube/iframe_api_reference#onError)
or require an account. Use **↗** to open those on YouTube.

## SoA Desktop for Mac

Open **SoA Desktop**, then **+ → Web**. Choose ChatGPT, Claude or Gemini, or
enter an HTTPS address. In this app, pages run directly in separate native
WebKit views inside the terminal strip. Click a terminal and return to the
Web tab to continue typing. Use **×** beside the address to dismiss a popup.
The site’s own controls handle sign-in, uploads and text editing. The **↗**
button opens the current site's home page in the default browser. Localhost
previews and ordinary desktop browser sessions keep their existing behavior.

| Action | Shortcut |
| --- | --- |
| New Web tab | ⌘T |
| Address | ⌘L |
| Next or previous tab, including terminals | Control-Tab or Control-Shift-Tab |
| Back or forward | ⌘[ or ⌘] |
| Reload Web tab | ⌘R |
| Close Web tab | ⌘W |

On macOS 14 or later with the Apple developer command-line tools installed,
start the existing local daemon on 127.0.0.1 port 4010 and build from the
repository root.

```sh
scripts/build-macos "$HOME/Applications"
open "$HOME/Applications/SoA Desktop.app"
```

The script builds and signs locally for this Mac. It leaves the older Son of
Anton app untouched. Run `tools/check_macos.sh` for an isolated smoke test.
It uses disposable website data, port 7411 and the public ChatGPT and Claude
landing pages. It does not enter credentials or send chat messages.

The dashboard has its own storage and retains the daemon's normal access
checks. Sites share a separate persistent WebKit store with standard web
origin isolation. They cannot call the native dashboard bridge. The address
bar reports only the current origin after navigation, keeping sign-in
callbacks in WebKit. Saved Web tabs are local to this app. Your regular browser's
logins and preferences are separate. Sign in once in the app, subject to
each provider's requirements. Some providers [restrict embedded
sign-in](https://support.google.com/accounts/answer/7675428?hl=en). If a
redirect returns HTTP 400, **Start again** opens the site's home page without
replaying the failed URL. Save drafts before reloading or closing a page.

To roll back, quit SoA Desktop and use the previous browser dashboard.
Removing the app leaves the daemon, terminal sessions and website data intact.

## Sign in from the browser dashboard on the Mac

Google [may reject sign-in in embedded or software-controlled browsers](https://support.google.com/accounts/answer/7675428?hl=en).
When the dashboard connects to the Mac over localhost, the optional sign-in
helper lets you sign in directly in Chrome.

1. When a streamed ChatGPT, Claude, Gemini or YouTube tab reaches Google
   sign-in, select **Open Chrome**. You can also choose **Chrome sign-in**
   from the toolbar before starting. **Stay in tab** dismisses the prompt
   for this visit. Nothing opens automatically.
2. Sign in on the provider's site in the separate Chrome window. Complete any
   verification there. You can keep using Chrome until you are ready to switch.
3. Once signed in, save any drafts. Return to the dashboard and choose
   **Use in SoA**. This quits just the dedicated Chrome instance and reopens
   the provider in the same Web tab. **Discard sign-in** closes the new
   instance and discards its temporary profile, keeping the original tab.

The native window uses a new Chrome profile on this Mac. SoA never attaches
browser controls during this step or reads or transfers cookies. After you
switch, the streamed tab uses the same profile. Only the provider can confirm
a login or decide how long it lasts. Other open pages keep their profiles
and drafts. New tabs for this provider use the selected profile. The **↗**
button opens your regular browser separately and does not transfer a login.

The sign-in helper listens on 127.0.0.1:6092. It accepts only trusted local
dashboard requests, rejects forwarded requests and opens fixed provider
homepages. It cannot launch arbitrary URLs or select an existing profile.
An unclaimed profile expires 30 minutes after its Chrome instance exits.
YouTube browsing uses its own profile. Embedded videos still use the separate
privacy-enhanced player. On remote and VM connections, the prompt opens the
provider on your current device. That separate session stays on the device.
The Mac sign-in helper is only available over a local connection.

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
these tabs. The helper accepts the three chat providers, YouTube and their
allowed sign-in or consent hosts. It never proxies arbitrary external sites
or changes framing policies.
A dropped connection has 90 seconds to rejoin its live page. A dashboard reload
opens fresh pages. There is no database migration or daemon restart.

For a standard local installation with Google Chrome, from the repository root,
install each missing helper once for the signed-in Mac user.

```sh
cp deploy/launchd/com.soa-web.chat-browser.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.soa-web.chat-browser.plist
cp deploy/launchd/com.soa-web.chat-login.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.soa-web.chat-login.plist
```

For development, set `SOA_WEB_STATE_DIR` and `SOA_WEB_PORT` to match the
daemon, then run `node scripts/soa-chat-browser` and `node scripts/soa-chat-login` in the same account.
Defaults support the production dashboard and loopback daemon origins. Only
add trusted dashboard origins to `SOA_WEB_ALLOWED_ORIGINS`. Do not publish
or forward the helper port. To stop the helper, use
`launchctl bootout "gui/$(id -u)/com.soa-web.chat-browser"` and remove its
LaunchAgent plist. To disable only native sign-in, finish pending sign-ins,
then use `launchctl bootout "gui/$(id -u)/com.soa-web.chat-login"` and remove
its plist. Existing chat profiles remain intact.

Run `node --test server/test/browserWorkspace.test.js server/test/chatBrowser.test.js server/test/chatService.test.js server/test/chatLogin.test.js`
and `node tools/check_browser_workspace.cjs` with Playwright and Chromium.
Set `SOA_BROWSER_EXECUTABLE` to use a locally installed Chrome.
