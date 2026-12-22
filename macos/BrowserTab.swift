import AppKit
import WebKit

// Each site runs as a top-level WebKit page, in a persistent data store separate
// from the dashboard. Guest configurations never inherit the dashboard bridge.
enum BrowserPolicy {
    static func accepts(_ url: URL?) -> Bool {
        guard let url, url.scheme?.lowercased() == "https", let host = url.host?.lowercased(),
              !host.isEmpty, url.user == nil, url.password == nil else { return false }
        let name = host.trimmingCharacters(in: CharacterSet(charactersIn: ".[]"))
        return !["localhost", "::1", "0.0.0.0", "::"].contains(name) &&
            !name.hasSuffix(".localhost") && !name.hasPrefix("127.") && !name.hasPrefix("::ffff:127.")
    }

    // OAuth paths, queries and fragments belong to WebKit. Only the origin
    // travels to the dashboard, never a callback URL or a login code.
    static func address(_ url: URL?) -> String {
        guard accepts(url), let url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "" }
        parts.path = "/"
        parts.query = nil
        parts.fragment = nil
        return parts.string ?? ""
    }
}

@MainActor
final class BrowserTab: NSObject, WKNavigationDelegate, WKUIDelegate {
    let id: String
    private let publish: ([String: Any]) -> Void
    private let page: WKWebView
    private var popup: WKWebView?
    private var error = ""
    private var badRequest = false
    private var observations: [NSKeyValueObservation] = []
    private var frame: CGRect = .zero
    private weak var container: NSView?
    var current: WKWebView { popup ?? page }

    init(id: String, url: URL, store: WKWebsiteDataStore, publish: @escaping ([String: Any]) -> Void) {
        self.id = id
        self.publish = publish
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        page = WKWebView(frame: .zero, configuration: config)
        super.init()
        configure(current)
        navigate(url)
    }

    private func configure(_ page: WKWebView) {
        page.navigationDelegate = self
        page.uiDelegate = self
        page.allowsBackForwardNavigationGestures = true
        observations = [page.observe(\.url, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.report() }
        }, page.observe(\.isLoading, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.report() }
        }]
    }

    func report() {
        publish(["id": id, "address": BrowserPolicy.address(current.url), "loading": current.isLoading,
                 "back": current.canGoBack, "forward": current.canGoForward,
                 "popup": popup != nil, "error": error, "badRequest": badRequest])
    }

    func place(in parent: NSView, frame: CGRect) {
        container = parent
        self.frame = frame
        current.frame = frame
        if current.superview !== parent { parent.addSubview(current) }
    }

    func hide() {
        container = nil
        current.removeFromSuperview()
    }

    func close() {
        hide()
        observations.removeAll()
        for page in [page, popup].compactMap({ $0 }) {
            page.navigationDelegate = nil
            page.uiDelegate = nil
            page.stopLoading()
        }
    }

    func navigate(_ url: URL) {
        guard BrowserPolicy.accepts(url) else { return }
        dismiss()
        current.load(URLRequest(url: url))
    }

    func dismiss() {
        guard let child = popup else { return }
        child.removeFromSuperview()
        child.uiDelegate = nil
        child.navigationDelegate = nil
        child.stopLoading()
        popup = nil
        error = ""
        badRequest = false
        configure(current)
        if let container { place(in: container, frame: frame) }
        report()
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard webView === current, container != nil, popup == nil, action.targetFrame == nil,
              BrowserPolicy.accepts(action.request.url) || action.request.url?.absoluteString == "about:blank" else { return nil }
        // Use WebKit's supplied configuration so window.opener, postMessage,
        // redirects and window.close work for interactive sign-in.
        let child = WKWebView(frame: frame, configuration: configuration)
        webView.removeFromSuperview()
        popup = child
        error = ""
        badRequest = false
        configure(child)
        if let container { place(in: container, frame: frame) }
        report()
        return child
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView === popup { dismiss() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.targetFrame?.isMainFrame == false { decisionHandler(.allow); return }
        let url = action.request.url
        let ok = BrowserPolicy.accepts(url) || (url?.absoluteString == "about:blank" && (webView === popup || action.targetFrame == nil))
        decisionHandler(ok ? .allow : .cancel)
        if !ok && webView === current {
            error = "This tab can only open secure web pages."
            report()
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard webView === current else { return }
        error = ""
        badRequest = false
        report()
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        #if SOA_BROWSER_TEST
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse {
            print("page", http.url?.host ?? "-", http.statusCode)
        }
        #endif
        if webView === current, response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode == 400 {
            badRequest = true
            error = "Bad Request (400) from " + (http.url?.host ?? "this site") + "."
            report()
        }
        decisionHandler(response.canShowMIMEType ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === current { report() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError failure: Error) {
        guard webView === current, (failure as NSError).code != NSURLErrorCancelled else { return }
        error = "Page could not load. Check the address or reload."
        report()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError failure: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: failure)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === current {
            error = "Web page stopped. Reload to try again."
            report()
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        guard webView === current, let window = webView.window else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }
}
