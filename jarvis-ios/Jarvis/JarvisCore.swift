import UIKit
import WebKit
import AVFoundation

/// Le cœur de l'appli : la page Jarvis, le pont micro, l'assistant d'arrière-plan et les commandes en attente.
final class JarvisCore: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    static let shared = JarvisCore()
    static let home = URL(string: "https://debyfamille-cloud.github.io/Ma-music/jarvis/?app=1")!

    private(set) var web: WKWebView?
    let speech = SpeechBridge()
    lazy var assistant = BackgroundAssistant(speech: speech)
    private var pending: [String] = []
    private var active = true
    private var pageReady = false

    func makeWebView() -> WKWebView {
        if let w = web { return w }
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.websiteDataStore = .default()
        let uc = cfg.userContentController
        uc.add(self, name: "jarvisSR")
        uc.add(self, name: "jarvisApp")
        uc.addUserScript(WKUserScript(source: Polyfill.js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let w = WKWebView(frame: .zero, configuration: cfg)
        w.isOpaque = false
        w.backgroundColor = .black
        w.scrollView.backgroundColor = .black
        w.scrollView.contentInsetAdjustmentBehavior = .never
        w.scrollView.bounces = false
        w.navigationDelegate = self
        w.uiDelegate = self
        if #available(iOS 16.4, *) { w.isInspectable = true }
        web = w
        speech.onEvent = { [weak self] ev in self?.sendToPage("__jarvisSR", ev) }
        // CarPlay / Bluetooth et température du téléphone -> la page
        NotificationCenter.default.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(thermalChanged(_:)), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
        _ = assistant
        w.load(URLRequest(url: Self.home))
        return w
    }

    // MARK: page ⇄ appli
    private func sendToPage(_ fn: String, _ value: Any) {
        guard let d = try? JSONSerialization.data(withJSONObject: [value]), let s = String(data: d, encoding: .utf8) else { return }
        web?.evaluateJavaScript("window.\(fn) && window.\(fn)(\(s)[0])", completionHandler: nil)
    }

    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if message.name == "jarvisSR" { speech.handle(body); return }
        switch body["cmd"] as? String {
        case "ready": pageReady = true; flush(); pushRoute(); pushThermal()
        case "bg": assistant.configure(body)
        default: break
        }
    }

    // MARK: voiture, Bluetooth, chaleur
    @objc private func routeChanged(_ n: Notification) { DispatchQueue.main.async { self.pushRoute() } }
    @objc private func thermalChanged(_ n: Notification) { DispatchQueue.main.async { self.pushThermal() } }
    func pushRoute() {
        var car = false, bt = false, name = ""
        for o in AVAudioSession.sharedInstance().currentRoute.outputs {
            switch o.portType {
            case .carAudio: car = true; name = o.portName
            case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE: bt = true; if name.isEmpty { name = o.portName }
            default: break
            }
        }
        sendToPage("__jarvisRoute", ["car": car, "bt": bt, "name": name])
    }
    func pushThermal() { sendToPage("__jarvisThermal", ProcessInfo.processInfo.thermalState.rawValue) }

    /// Commande venue de Siri, d'une notification ou de l'arrière-plan.
    func queue(_ cmd: String) {
        let c = cmd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !c.isEmpty else { return }
        pending.append(c)
        flush()
    }

    private func flush() {
        guard pageReady, active, !pending.isEmpty else { return }
        let list = pending
        pending = []
        for (i, c) in list.enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4 + Double(i) * 1.5) { self.sendToPage("__jarvisRun", c) }
        }
    }

    func setActive(_ on: Bool) {
        active = on
        if on {
            assistant.stop()
            speech.configureSession()
            web?.evaluateJavaScript("window.__jarvisResume && window.__jarvisResume()", completionHandler: nil)
            flush()
        } else {
            assistant.startIfEnabled()
        }
    }

    // MARK: navigation
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = action.request.url, let scheme = u.scheme?.lowercased() else { return decisionHandler(.allow) }
        if ["http", "https", "about", "blob", "data", "file"].contains(scheme) { return decisionHandler(.allow) }
        UIApplication.shared.open(u)      // roblox://, spotify:, tel:… : on ouvre l'appli
        decisionHandler(.cancel)
    }

    // Liens « nouvel onglet » : Safari ou l'appli concernée
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url { UIApplication.shared.open(u) }
        return nil
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.grant)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        pageReady = false
        webView.reload()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let html = """
        <html><body style="background:#000;color:#3fd0ff;font:18px -apple-system;text-align:center;padding:40% 24px">
        <h2>JARVIS</h2><p>Pas de connexion internet.</p>
        <p><a href="\(Self.home.absoluteString)" style="color:#fff">Réessayer</a></p></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: alertes de la page
    private func topController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        var vc = scene?.keyWindow?.rootViewController
        while let p = vc?.presentedViewController { vc = p }
        return vc
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        guard let vc = topController() else { return completionHandler() }
        vc.present(a, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Annuler", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        guard let vc = topController() else { return completionHandler(false) }
        vc.present(a, animated: true)
    }
}
