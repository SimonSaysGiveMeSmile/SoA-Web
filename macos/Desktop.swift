import AppKit
import WebKit

private final class Stage: NSView {
    override var isFlipped: Bool { true }
}

@MainActor
final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    #if SOA_BROWSER_TEST
    let home = URL(string: "http://127.0.0.1:7411/")!
    let sites = WKWebsiteDataStore.nonPersistent()
    #else
    let home = URL(string: "http://127.0.0.1:4010/")!
    let sites = WKWebsiteDataStore(forIdentifier: UUID(uuidString: "54AE2EC8-65F5-4A27-B84D-70962FC76A9D")!)
    #endif
    var window: NSWindow!
    var dashboard: WKWebView!
    private(set) var tabs = [String: BrowserTab]()
    private(set) var selected: String?
    private let stage = Stage()
    private let offline = NSButton(title: "Reconnect to Son of Anton", target: nil, action: nil)

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenus()
        let visible = NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: min(1460, visible.width * 0.94),
                         height: min(960, visible.height * 0.9)),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Son of Anton"
        window.minSize = NSSize(width: 760, height: 470)
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("SoA Desktop")
        window.contentView = stage
        let config = WKWebViewConfiguration()
        #if SOA_BROWSER_TEST
        config.websiteDataStore = .nonPersistent()
        #endif
        config.userContentController.add(self, name: "soaBrowser")
        // This app is installed alongside the local daemon. Skip the public
        // site's installer introduction, without changing server authentication.
        config.userContentController.addUserScript(WKUserScript(source: """
            if (location.origin === '\(home.absoluteString.dropLast())' && location.pathname === '/') {
                localStorage.setItem('soa_web_welcomed', '1');
            }
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        dashboard = WKWebView(frame: stage.bounds, configuration: config)
        dashboard.autoresizingMask = [.width, .height]
        dashboard.navigationDelegate = self
        dashboard.uiDelegate = self
        stage.addSubview(dashboard)
        offline.target = self
        offline.action = #selector(loadDashboard)
        offline.isHidden = true
        offline.translatesAutoresizingMaskIntoConstraints = false
        stage.addSubview(offline)
        NSLayoutConstraint.activate([offline.centerXAnchor.constraint(equalTo: stage.centerXAnchor),
                                     offline.centerYAnchor.constraint(equalTo: stage.centerYAnchor)])
        window.makeKeyAndOrderFront(nil)
        loadDashboard()
        #if SOA_BROWSER_TEST
        runTests()
        #endif
    }

    @objc func loadDashboard() {
        offline.isHidden = true
        dashboard.load(URLRequest(url: home, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func isDashboard(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == home.scheme && url.host == home.host && url.port == home.port &&
            url.user == nil && url.password == nil && ["/", "/index.html"].contains(url.path)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame != false else { decisionHandler(.allow); return }
        if isDashboard(action.request.url), action.targetFrame != nil { decisionHandler(.allow); return }
        decisionHandler(.cancel)
        // Keep remote documents out of the privileged dashboard view.
        if let url = action.request.url, BrowserPolicy.accepts(url), action.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        tabs.values.forEach { $0.close() }
        tabs.removeAll()
        selected = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { offline.isHidden = false }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        tabs.values.forEach { $0.hide() }
        offline.isHidden = false
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard frame.isMainFrame, isDashboard(frame.request.url) else { completionHandler(nil); return }
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { reply in completionHandler(reply == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, isDashboard(frame.request.url) else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { reply in completionHandler(reply == .alertFirstButtonReturn) }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === dashboard, message.frameInfo.isMainFrame, isDashboard(dashboard.url),
              isDashboard(message.frameInfo.request.url), message.name == "soaBrowser",
              let data = message.body as? [String: Any], let action = data["action"] as? String,
              let id = data["id"] as? String, id.range(of: "^web-[a-zA-Z0-9-]{8,80}$", options: .regularExpression) != nil else { return }
        if action == "create" || action == "navigate" {
            guard let raw = data["url"] as? String, raw.utf8.count <= 4096, let url = URL(string: raw),
                  BrowserPolicy.accepts(url) else { return }
            if action == "navigate" { tabs[id]?.navigate(url); return }
            guard tabs[id] == nil, tabs.count < 16 else { return }
            tabs[id] = BrowserTab(id: id, url: url, store: sites) { [weak self] state in
                self?.dashboard.callAsyncJavaScript(
                    "window.dispatchEvent(new CustomEvent('soa-native-state', { detail: state }))",
                    arguments: ["state": state], in: nil, in: .page, completionHandler: nil)
            }
            return
        }
        guard let tab = tabs[id] else { return }
        switch action {
        case "place":
            guard let frame = frameForCell(data) else { return }
            if let old = selected, old != id { tabs[old]?.hide() }
            selected = id
            tab.place(in: stage, frame: frame)
        case "hide":
            tab.hide()
            if selected == id { selected = nil }
        case "close":
            tab.close()
            tabs[id] = nil
            if selected == id { selected = nil }
        case "back": tab.current.goBack()
        case "forward": tab.current.goForward()
        case "dismiss": tab.dismiss()
        case "reload": tab.current.reload()
        case "external":
            // Never send an OAuth redirect or login parameters to another app.
            if let origin = URL(string: BrowserPolicy.address(tab.current.url)) { NSWorkspace.shared.open(origin) }
        default: break
        }
    }

    private func frameForCell(_ data: [String: Any]) -> CGRect? {
        guard let x = data["left"] as? Double, let y = data["top"] as? Double,
              let w = data["width"] as? Double, let h = data["height"] as? Double,
              let vw = data["vw"] as? Double, let vh = data["vh"] as? Double,
              [x,y,w,h,vw,vh].allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 32768 }),
              vw > 0, vh > 0, y >= 36, w > 0, h > 0, x + w <= vw + 1, y + h <= vh + 1 else { return nil }
        let sx = dashboard.bounds.width / vw, sy = dashboard.bounds.height / vh
        return CGRect(x: x * sx, y: y * sy, width: w * sx, height: h * sy).intersection(stage.bounds)
    }

    private func installMenus() {
        let main = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem()
            main.addItem(item)
            let sub = NSMenu(title: title)
            item.submenu = sub
            return sub
        }
        let app = menu("SoA Desktop")
        app.addItem(withTitle: "Hide SoA Desktop", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit SoA Desktop", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = menu("File")
        let edit = menu("Edit")
        for (label, selector, key) in [("Undo","undo:","z"), ("Redo","redo:","Z"), ("Cut","cut:","x"),
                                       ("Copy","copy:","c"), ("Paste","paste:","v"), ("Select All","selectAll:","a")] {
            edit.addItem(withTitle: label, action: Selector(selector), keyEquivalent: key)
        }
        let view = menu("View")
        func command(_ menu: NSMenu, _ label: String, _ key: String, _ action: String) {
            let item = menu.addItem(withTitle: label, action: #selector(performCommand(_:)), keyEquivalent: key)
            item.target = self
            item.representedObject = action
        }
        command(file, "New Web Tab", "t", "new")
        command(file, "Close Web Tab", "w", "close")
        file.addItem(.separator())
        command(file, "ChatGPT", "", "https://chatgpt.com/")
        command(file, "Claude", "", "https://claude.ai/")
        command(file, "Gemini", "", "https://gemini.google.com/")
        command(view, "Focus Address", "l", "address")
        command(view, "Reload Web Tab", "r", "reload")
        command(view, "Back", "[", "back")
        command(view, "Forward", "]", "forward")
        command(view, "Next Tab", "\t", "next")
        view.items.last?.keyEquivalentModifierMask = [.control]
        command(view, "Previous Tab", "\t", "previous")
        view.items.last?.keyEquivalentModifierMask = [.control, .shift]
        let win = menu("Window")
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Zoom", action: #selector(NSWindow.zoom(_:)), keyEquivalent: "")
        NSApp.windowsMenu = win
        NSApp.mainMenu = main
    }

    @objc private func performCommand(_ item: NSMenuItem) {
        guard let action = item.representedObject as? String, isDashboard(dashboard.url) else { return }
        window.makeFirstResponder(dashboard)
        dashboard.callAsyncJavaScript("""
            const web = window.__SOA_WEB__?._shell?._browserWorkspace;
            if (!web || document.querySelector('.soa-modal-backdrop')) return;
            if (action === 'next' || action === 'previous') {
                const order = [...web.app._displayOrder(), ...web.pages.map(p => p.id)];
                const at = order.indexOf(web.selectedId ?? web.app.activeId);
                const step = action === 'next' ? 1 : -1;
                if (order.length) web.app._activate(order[(at + step + order.length) % order.length]);
            } else if (action === 'new') web.show();
            else if (action.startsWith('https://')) web.show(action);
            else if (action === 'address') {
                if (!web.visible) web.show();
                web.address.focus();
                web.address.select();
            } else if (web.visible) {
                if (action === 'close') web.close(web.selectedId);
                else if (action === 'reload') web.reload();
                else if (action === 'back') web.backButton.click();
                else if (action === 'forward') web.forwardButton.click();
            }
            """, arguments: ["action": action], in: nil, in: .page, completionHandler: nil)
    }
}
