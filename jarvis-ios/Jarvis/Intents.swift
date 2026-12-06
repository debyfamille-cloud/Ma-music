import AppIntents

/// « Dis Siri, Jarvis » : Siri demande ce que tu veux, puis Jarvis s'en occupe (sans toucher l'écran).
struct AskJarvisIntent: AppIntent {
    static let title: LocalizedStringResource = "Demander à Jarvis"
    static let description = IntentDescription("Envoie une demande à Jarvis.")
    static let openAppWhenRun: Bool = true

    @Parameter(title: "Demande", requestValueDialog: IntentDialog("Oui ? Qu'est-ce que je fais ?"))
    var demande: String

    @MainActor
    func perform() async throws -> some IntentResult {
        JarvisCore.shared.queue(demande)
        return .result()
    }
}

struct JarvisShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: AskJarvisIntent(),
                    phrases: ["\(.applicationName)", "Demande à \(.applicationName)", "Parle à \(.applicationName)", "Hey \(.applicationName)"],
                    shortTitle: "Demander à Jarvis",
                    systemImageName: "waveform.circle")
    }
}
