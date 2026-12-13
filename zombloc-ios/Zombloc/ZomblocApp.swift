import SwiftUI
import WebKit
import AVFoundation

@main
struct ZomblocApp: App {
    init() {
        // le son du jeu reste actif même si le bouton silencieux est activé
        try? AVAudioSession.sharedInstance().setCategory(.playback, options: [.mixWithOthers])
        try? AVAudioSession.sharedInstance().setActive(true)
    }
    var body: some Scene {
        WindowGroup {
            GameView()
                .ignoresSafeArea()
                .statusBarHidden(true)
                .persistentSystemOverlays(.hidden)
                .background(Color(red: 0.06, green: 0.08, blue: 0.11))
        }
    }
}

/// Le jeu est chargé depuis le site : chaque amélioration du site arrive directement dans l'appli.
/// Sans internet, l'appli utilise la copie du jeu rangée dedans.
/// Les records de l'ancienne version (copie locale) sont recopiés une fois vers la version en ligne.
final class GameCoordinator: NSObject, WKNavigationDelegate {
    static let online = URL(string: "https://debyfamille-cloud.github.io/Ma-music/jeu/?app=1")!
    static let saveKey = "zombloc_saves"
    static let keys = ["zombloc_opt", "zombloc_stats", "zombloc_best", "zombloc_lvl", "zombloc_story", "zombloc_creative"]
    weak var web: WKWebView?
    var usingLocal = false
    var migrating = false

    func start() {
        guard let web else { return }
        if UserDefaults.standard.string(forKey: Self.saveKey) == nil, let local = Self.localURL {
            // première ouverture : on lit les records de la copie locale avant de passer en ligne
            migrating = true
            web.loadFileURL(local, allowingReadAccessTo: local.deletingLastPathComponent())
        } else {
            loadOnline()
        }
    }

    static var localURL: URL? { Bundle.main.url(forResource: "index", withExtension: "html") }

    func loadOnline() {
        usingLocal = false
        web?.load(URLRequest(url: Self.online, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 12))
    }

    func loadLocal() {
        guard let web, let local = Self.localURL else { return }
        usingLocal = true
        web.loadFileURL(local, allowingReadAccessTo: local.deletingLastPathComponent())
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if migrating {
            migrating = false
            let js = "JSON.stringify(Object.fromEntries(\(Self.keysJS).map(k => [k, localStorage.getItem(k)]).filter(e => e[1] !== null)))"
            webView.evaluateJavaScript(js) { [weak self] result, _ in
                UserDefaults.standard.set((result as? String) ?? "{}", forKey: Self.saveKey)
                self?.installRestoreScript()
                self?.loadOnline()
            }
        }
    }

    static var keysJS: String { "[" + keys.map { "\"\($0)\"" }.joined(separator: ",") + "]" }

    /// Remet les records sauvegardés dans la page en ligne s'ils n'y sont pas encore.
    func installRestoreScript() {
        guard let web, let saved = UserDefaults.standard.string(forKey: Self.saveKey), saved.count > 2 else { return }
        let src = "try{const s=\(saved);for(const k in s){if(localStorage.getItem(k)===null)localStorage.setItem(k,s[k]);}}catch(e){}"
        web.configuration.userContentController.removeAllUserScripts()
        web.configuration.userContentController.addUserScript(WKUserScript(source: src, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if migrating { migrating = false; UserDefaults.standard.set("{}", forKey: Self.saveKey); loadOnline(); return }
        if !usingLocal { loadLocal() }   // pas d'internet : on joue avec la copie de l'appli
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if !usingLocal && !migrating && webView.url == nil { loadLocal() }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}

struct GameView: UIViewRepresentable {
    func makeCoordinator() -> GameCoordinator { GameCoordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.websiteDataStore = .default()
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = UIColor(red: 0.06, green: 0.08, blue: 0.11, alpha: 1)
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.navigationDelegate = context.coordinator
        context.coordinator.web = web
        context.coordinator.installRestoreScript()
        context.coordinator.start()
        return web
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
