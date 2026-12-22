// Build only with SOA_BROWSER_TEST. Both stores are ephemeral and the
// dashboard is an isolated local server. Never sign into a real account.
import AppKit
import WebKit

#if SOA_BROWSER_TEST
extension Desktop {
    func runTests() {
        setbuf(stdout, nil)
        Task { @MainActor in
            do {
                try await checkTabs()
                print("PASS: SoA Desktop WebKit smoke test")
                exit(0)
            } catch {
                print("FAIL: \(error)")
                let details = try? await dashboard.evaluateJavaScript("""
                    const cell=document.querySelector('.bw-native:not([hidden])'), rect=cell?.getBoundingClientRect();
                    const points = rect ? [rect.x+1,rect.x+rect.width/2,rect.right-1].flatMap(x=>[rect.y+1,rect.y+rect.height/2,rect.bottom-1].map(y=>document.elementFromPoint(x,y)?.className)) : [];
                    JSON.stringify({rect:rect?.toJSON(),points,hidden:document.hidden,vw:innerWidth,vh:innerHeight,ready:document.readyState, shell:!!window.__SOA_WEB__?._shell,
                    boot:document.getElementById('boot-status')?.textContent?.slice(0,80),
                    web:!!document.querySelector('.bw-native'),visible:!document.querySelector('.bw-panel')?.hidden,
                    modal:document.querySelector('[role=dialog]')?.className,menu:!!document.querySelector('#more-menu:not([hidden])')})
                """)
                print(details ?? "No dashboard loaded", "Native tabs:", tabs.count, "Visible:", selected != nil)
                if let id = selected, let page = tabs[id]?.current {
                    print("Guest origin:", BrowserPolicy.address(page.url))
                    let guest = try? await page.evaluateJavaScript("JSON.stringify({title:document.title.slice(0,60),ready:document.readyState,count:document.body?.innerText.length,input:!!document.querySelector('textarea,input,[contenteditable=true]'), badRequest:/^Bad Request/i.test(document.body?.innerText)})")
                    print(guest ?? "No guest document")
                }
                exit(1)
            }
        }
    }

    private struct Failure: Error { let description: String }
    private func until(_ label: String, _ check: () async throws -> Bool) async throws {
        for _ in 0..<120 {
            if (try? await check()) == true { return }
            try await Task.sleep(nanoseconds: 150_000_000)
        }
        throw Failure(description: label)
    }

    private func checkTabs() async throws {
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "http://localhost:4010/",
                    "https://127.0.0.1/", "https://[::1]/", "https://user:pass@example.com"] {
            if BrowserPolicy.accepts(URL(string: bad)) { throw Failure(description: "Unsafe URL") }
        }
        guard BrowserPolicy.address(URL(string: "https://auth.example.com/callback?code=test#fragment")) ==
            "https://auth.example.com/" else { throw Failure(description: "Callback exposed to dashboard") }
        try await until("Dashboard did not connect to the isolated PTY") {
            try await self.dashboard.evaluateJavaScript("!!window.__SOA_WEB__?._shell?.tabs?.size") as? Bool == true
        }
        try await Task.sleep(nanoseconds: 1500_000_000)
        _ = try await dashboard.evaluateJavaScript("""
            document.querySelector('.wn-card button')?.click();
            window.testShell = window.__SOA_WEB__._shell;
            window.testWeb = testShell._browserWorkspace;
            window.initialTab = testShell.activeId;
            document.querySelector('#new-tab').click();
            Array.from(document.querySelectorAll('.newtab-opt')).find(b=>b.textContent.includes('Web')).click();
            document.querySelector('[aria-label="Open ChatGPT"]').click(); true
        """)
        try await until("ChatGPT was never placed") { self.selected != nil }
        guard let firstID = selected, let first = tabs[firstID] else { throw Failure(description: "Missing tab") }
        let site = first.current
        guard site.configuration.websiteDataStore !== dashboard.configuration.websiteDataStore else {
            throw Failure(description: "Dashboard and sites must use separate stores")
        }
        try await until("ChatGPT composer unavailable") {
            try await site.evaluateJavaScript("!!document.querySelector('textarea,[contenteditable=true]')") as? Bool == true
        }
        guard try await site.evaluateJavaScript("!window.webkit?.messageHandlers?.soaBrowser") as? Bool == true else {
            throw Failure(description: "Site has access to the dashboard bridge")
        }
        guard try await dashboard.evaluateJavaScript("!document.querySelector('.bw-chat-screen,.bw-frame')") as? Bool == true else {
            throw Failure(description: "Unexpected stream or frame")
        }
        // Use a temporary input to verify text survives without posting to any site.
        _ = try await site.evaluateJavaScript("""
            const note = document.createElement('textarea'); note.id = 'test-note'; note.value = 'Keep this draft';
            document.body.append(note); true
        """)
        print("PASS: ChatGPT has a native composer and no bridge to the shell")
        _ = try await dashboard.evaluateJavaScript("testWeb.show('https://claude.ai/'); true")
        try await until("Claude was never placed") { self.selected != nil && self.selected != firstID }
        guard let secondID = selected, let second = tabs[secondID], second.current !== site, site.superview == nil else {
            throw Failure(description: "Guest views overlapped")
        }
        try await until("Claude sign-in page unavailable") {
            guard second.current.url?.host == "claude.ai" else { return false }
            return try await second.current.evaluateJavaScript("""
                /Claude/i.test(document.title) && !!document.querySelector('input:not([type=hidden]),[contenteditable=true],textarea')
            """) as? Bool == true
        }
        _ = try await dashboard.evaluateJavaScript("testShell._activate(initialTab); true")
        try await until("The terminal was covered") { self.selected == nil && second.current.superview == nil }
        _ = try await dashboard.evaluateJavaScript("document.querySelector('[aria-label=ChatGPT].bw-select').click(); true")
        try await until("Could not reselect ChatGPT") { self.selected == firstID && site.superview != nil }
        guard try await site.evaluateJavaScript("document.getElementById('test-note')?.value") as? String == "Keep this draft" else {
            throw Failure(description: "Unsent draft was lost")
        }
        let width = site.frame.width
        window.setContentSize(NSSize(width: window.frame.width > 1100 ? 910 : 1280, height: 680))
        try await until("Native site did not follow the resized cell") { site.frame.width != width && site.frame.maxX <= self.dashboard.bounds.maxX }
        _ = try await dashboard.evaluateJavaScript("document.querySelector('#new-tab').click(); true")
        try await until("The native site covered the new tab menu") { site.superview == nil }
        _ = try await dashboard.evaluateJavaScript("document.querySelector('.soa-newtab').parentElement.click(); true")
        try await until("The site did not return after the menu closed") { site.superview != nil }
        print("PASS: CLI, Claude and ChatGPT switch in the same window, preserve drafts and resize")
        _ = try await site.evaluateJavaScript("window.testChild = window.open('https://example.org/','_blank'); true")
        try await until("Popup did not open in the tab") { first.current !== site && first.current.superview != nil }
        _ = try await dashboard.evaluateJavaScript("testWeb.dismissButton.click(); true")
        try await until("Popup did not return to its opener") { first.current === site && site.superview != nil }
        _ = try await dashboard.evaluateJavaScript("testWeb.close(testWeb.active); testWeb.close(testWeb.active); true")
        try await until("Closing pages left native views behind") { self.tabs.isEmpty && self.selected == nil }
        print("PASS: popups stay in the tab, closing returns to the terminal")
    }
}
#endif
