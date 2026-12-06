import SwiftUI
import UserNotifications

@main
struct JarvisApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            JarvisWebView()
                .ignoresSafeArea()
                .background(Color.black)
                .preferredColorScheme(.dark)
        }
        .onChange(of: phase) { _, p in
            JarvisCore.shared.setActive(p == .active)
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }
    // Notification touchée : Jarvis fait la commande
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let cmd = response.notification.request.content.userInfo["cmd"] as? String {
            DispatchQueue.main.async { JarvisCore.shared.queue(cmd) }
        }
        completionHandler()
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
}

struct JarvisWebView: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebViewHolder { WKWebViewHolder(web: JarvisCore.shared.makeWebView()) }
    func updateUIView(_ uiView: WKWebViewHolder, context: Context) {}
}

import WebKit
/// Conteneur qui garde la page en plein écran (sous l'encoche comprise).
final class WKWebViewHolder: UIView {
    let web: WKWebView
    init(web: WKWebView) {
        self.web = web
        super.init(frame: .zero)
        backgroundColor = .black
        addSubview(web)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layoutSubviews() { super.layoutSubviews(); web.frame = bounds }
}
