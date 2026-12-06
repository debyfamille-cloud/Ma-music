import AVFoundation
import UserNotifications

/// Jarvis quand l'appli n'est pas à l'écran : il entend son nom, répond aux questions à voix haute,
/// lance les minuteurs, et envoie une notification pour ce qui a besoin de l'appli (musique, appels, photos…).
final class BackgroundAssistant: NSObject, AVSpeechSynthesizerDelegate {
    private let speech: SpeechBridge
    private let synth = AVSpeechSynthesizer()
    private let d = UserDefaults.standard
    private var awaiting = false
    private var awaitingTimer: Timer?
    private var busy = false
    private var history: [[String: String]] = []

    var enabled: Bool { d.bool(forKey: "bgOn") }
    private var name: String { d.string(forKey: "name") ?? "Jarvis" }
    private var user: String { d.string(forKey: "user") ?? "Monsieur" }

    init(speech: SpeechBridge) {
        self.speech = speech
        super.init()
        synth.delegate = self
        speech.onText = { [weak self] t, final in if final { self?.heard(t) } }
    }

    /// Réglages envoyés par la page (case « écouter en arrière-plan »). Les clés restent sur ce téléphone.
    func configure(_ b: [String: Any]) {
        let on = (b["on"] as? Bool) ?? false
        d.set(on, forKey: "bgOn")
        for k in ["name", "user", "groq", "gemini", "cerebras"] {
            if let v = b[k] as? String { d.set(v, forKey: k) }
        }
        if on { UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in } }
    }

    func startIfEnabled() {
        guard enabled else { return }
        awaiting = false
        speech.startNative()
    }

    func stop() {
        awaitingTimer?.invalidate()
        awaiting = false
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        speech.muted = false
        speech.stopNative()
    }

    // MARK: ce qu'il entend
    private func wakeRange(_ t: String) -> Range<String.Index>? {
        let words = [name, "jarvis", "jarvisse", "djarvis", "jarvice", "jar vis", "jarvi", "charvis"]
        for w in words where !w.isEmpty {
            if let r = t.range(of: w, options: [.caseInsensitive, .diacriticInsensitive]) { return r }
        }
        return nil
    }

    private func heard(_ text: String) {
        guard speech.nativeMode, !busy else { return }
        if awaiting {
            awaiting = false; awaitingTimer?.invalidate()
            return handle(text)
        }
        guard let r = wakeRange(text) else { return }
        let rest = String(text[r.upperBound...]).trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?"))
        if rest.count < 3 {
            awaiting = true
            say("Oui, \(user) ?")
            awaitingTimer?.invalidate()
            awaitingTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: false) { [weak self] _ in self?.awaiting = false }
        } else {
            handle(rest)
        }
    }

    private func norm(_ s: String) -> String {
        s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "fr_FR"))
    }

    private func handle(_ cmd: String) {
        let n = norm(cmd)
        // Minuteur : directement depuis l'arrière-plan
        if n.contains("minuteur") || n.contains("timer") || n.contains("compte a rebours") {
            if let s = duration(n) { return timer(s) }
        }
        // Ce qui a besoin de l'appli : notification à toucher
        let needsApp = ["mets", "met ", "joue", "lance", "ouvre", "appelle", "musique", "chanson", "spotify", "youtube", "photo", "camera",
                        "rappelle", "reveille", "alarme", "note", "liste", "ecran", "projet", "quiz", "jeu", "traduis", "emploi du temps",
                        "controle", "groupe", "envoie", "partage", "pause", "suivante", "volume", "lampe"]
        let keys = [d.string(forKey: "groq") ?? "", d.string(forKey: "gemini") ?? "", d.string(forKey: "cerebras") ?? ""]
        if needsApp.contains(where: { n.contains($0) }) || keys.allSatisfy({ $0.isEmpty }) {
            notify(cmd)
            return say("C'est noté. Touche la notification et je m'en occupe.")
        }
        // Question : réponse de l'IA, à voix haute
        busy = true
        ask(cmd) { answer in
            self.busy = false
            if let a = answer, !a.isEmpty { self.say(a) } else { self.notify(cmd); self.say("Je n'arrive pas à joindre l'IA. Touche la notification pour réessayer dans l'appli.") }
        }
    }

    private func duration(_ n: String) -> Int? {
        let nums = ["une": 1, "un": 1, "deux": 2, "trois": 3, "quatre": 4, "cinq": 5, "six": 6, "sept": 7, "huit": 8, "neuf": 9, "dix": 10, "quinze": 15, "vingt": 20, "trente": 30, "quarante": 40, "quarante-cinq": 45]
        var total = 0
        let words = n.replacingOccurrences(of: ",", with: " ").split(separator: " ").map(String.init)
        for (i, w) in words.enumerated() where i > 0 {
            let v = Int(words[i - 1]) ?? nums[words[i - 1]] ?? 0
            if w.hasPrefix("heure") { total += v * 3600 }
            else if w.hasPrefix("minute") || w == "min" { total += v * 60 }
            else if w.hasPrefix("seconde") || w == "s" { total += v }
        }
        return total > 0 ? total : nil
    }

    private func label(_ s: Int) -> String {
        let h = s / 3600, m = (s % 3600) / 60, sec = s % 60
        return [h > 0 ? "\(h) heure\(h > 1 ? "s" : "")" : "", m > 0 ? "\(m) minute\(m > 1 ? "s" : "")" : "", sec > 0 ? "\(sec) seconde\(sec > 1 ? "s" : "")" : ""]
            .filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func timer(_ s: Int) {
        let c = UNMutableNotificationContent()
        c.title = "⏰ \(name)"
        c.body = "Le minuteur de \(label(s)) est terminé !"
        c.sound = .default
        let req = UNNotificationRequest(identifier: "timer-\(Date().timeIntervalSince1970)", content: c, trigger: UNTimeIntervalNotificationTrigger(timeInterval: TimeInterval(s), repeats: false))
        UNUserNotificationCenter.current().add(req)
        say("Minuteur de \(label(s)) lancé.")
    }

    private func notify(_ cmd: String) {
        let c = UNMutableNotificationContent()
        c.title = name
        c.body = "« \(cmd) » — touche pour que je m'en occupe."
        c.sound = .default
        c.userInfo = ["cmd": cmd]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
    }

    // MARK: voix
    func say(_ text: String) {
        speech.muted = true
        let u = AVSpeechUtterance(string: text)
        u.voice = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix("fr") }.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: "fr-FR")
        u.rate = 0.52
        speech.configureSession()
        synth.speak(u)
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { if !self.synth.isSpeaking { self.speech.muted = false } }
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { speech.muted = false }

    // MARK: IA (Groq → Cerebras → Gemini), réponses courtes à lire à voix haute
    private func system() -> String {
        let df = DateFormatter(); df.locale = Locale(identifier: "fr_FR"); df.dateStyle = .full; df.timeStyle = .short
        return "Tu es \(name), l'assistant vocal personnel de l'utilisateur, façon majordome IA futuriste : poli, efficace, une pointe d'humour. Tu appelles l'utilisateur « \(user) ». Réponds en français, en 1 à 3 phrases courtes faites pour être lues à voix haute : pas de listes, pas de markdown, pas d'émojis. Date et heure : \(df.string(from: Date()))."
    }

    private func ask(_ q: String, done: @escaping (String?) -> Void) {
        var msgs: [[String: String]] = [["role": "system", "content": system()]]
        msgs += history.suffix(6)
        msgs.append(["role": "user", "content": q])
        let tries: [(String, String, [String])] = [
            ("https://api.groq.com/openai/v1/chat/completions", d.string(forKey: "groq") ?? "", ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"]),
            ("https://api.cerebras.ai/v1/chat/completions", d.string(forKey: "cerebras") ?? "", ["gpt-oss-120b", "llama-3.3-70b"]),
        ].filter { !$0.1.isEmpty }
        func finish(_ a: String?) {
            DispatchQueue.main.async {
                if let a = a { self.history += [["role": "user", "content": q], ["role": "assistant", "content": a]]; self.history = Array(self.history.suffix(12)) }
                done(a)
            }
        }
        func openAI(_ i: Int, _ m: Int) {
            guard i < tries.count else { return gemini(q, finish) }
            let (url, key, models) = tries[i]
            guard m < models.count else { return openAI(i + 1, 0) }
            var r = URLRequest(url: URL(string: url)!)
            r.httpMethod = "POST"; r.timeoutInterval = 20
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
            r.httpBody = try? JSONSerialization.data(withJSONObject: ["model": models[m], "messages": msgs, "max_tokens": 300, "temperature": 0.6])
            URLSession.shared.dataTask(with: r) { data, resp, _ in
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if code == 200, let data = data, let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let ch = (j["choices"] as? [[String: Any]])?.first, let msg = ch["message"] as? [String: Any], let t = msg["content"] as? String {
                    return finish(Self.clean(t))
                }
                if code == 400 || code == 404 { openAI(i, m + 1) } else { openAI(i + 1, 0) }
            }.resume()
        }
        openAI(0, 0)
    }

    private func gemini(_ q: String, _ finish: @escaping (String?) -> Void) {
        let key = d.string(forKey: "gemini") ?? ""
        guard !key.isEmpty, let url = URL(string: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent") else { return finish(nil) }
        var contents: [[String: Any]] = history.suffix(6).map { ["role": $0["role"] == "assistant" ? "model" : "user", "parts": [["text": $0["content"] ?? ""]]] }
        contents.append(["role": "user", "parts": [["text": q]]])
        var r = URLRequest(url: url)
        r.httpMethod = "POST"; r.timeoutInterval = 20
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(key, forHTTPHeaderField: "x-goog-api-key")
        r.httpBody = try? JSONSerialization.data(withJSONObject: ["system_instruction": ["parts": [["text": system()]]], "contents": contents])
        URLSession.shared.dataTask(with: r) { data, _, _ in
            guard let data = data, let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let c = (j["candidates"] as? [[String: Any]])?.first, let content = c["content"] as? [String: Any],
                  let parts = content["parts"] as? [[String: Any]] else { return finish(nil) }
            let t = parts.compactMap { ($0["thought"] as? Bool) == true ? nil : $0["text"] as? String }.joined()
            finish(t.isEmpty ? nil : Self.clean(t))
        }.resume()
    }

    private static func clean(_ t: String) -> String {
        var s = t
        while let a = s.range(of: "<think>"), let b = s.range(of: "</think>"), a.lowerBound < b.upperBound { s.removeSubrange(a.lowerBound..<b.upperBound) }
        return s.replacingOccurrences(of: "*", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
