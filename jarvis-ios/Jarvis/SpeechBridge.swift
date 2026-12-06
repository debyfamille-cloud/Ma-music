import AVFoundation
import Speech

/// Reconnaissance vocale de l'iPhone (sur l'appareil quand c'est possible).
/// Elle sert à la page Jarvis (premier plan) et à l'assistant d'arrière-plan.
final class SpeechBridge {
    var onEvent: (([String: Any]) -> Void)?          // vers la page
    var onText: ((String, Bool) -> Void)?             // vers l'assistant d'arrière-plan (texte, fin de phrase)

    private let engine = AVAudioEngine()
    private var recognizer = SFSpeechRecognizer(locale: Locale(identifier: "fr-FR"))
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var tapInstalled = false
    private var jsId = 0
    private var lastText = ""
    private var lastAlts: [String] = []
    private var emitted = true
    private var silence: Timer?
    private var restarts = 0
    private(set) var nativeMode = false
    var silenceDelay: TimeInterval = 1.0
    var muted = false                                  // pendant que Jarvis parle (arrière-plan)

    private var listening: Bool { jsId != 0 || nativeMode }

    // MARK: messages de la page
    func handle(_ b: [String: Any]) {
        let id = (b["id"] as? Int) ?? Int((b["id"] as? Double) ?? 0)
        switch b["cmd"] as? String {
        case "start":
            if nativeMode { send(["type": "error", "id": id, "error": "aborted"]); send(["type": "end", "id": id]); return }
            if jsId != 0 && jsId != id { send(["type": "end", "id": jsId]) }
            jsId = id
            if let l = b["lang"] as? String, !l.isEmpty, recognizer?.locale.identifier != l.replacingOccurrences(of: "-", with: "_") {
                recognizer = SFSpeechRecognizer(locale: Locale(identifier: l))
            }
            begin { ok in
                guard self.jsId == id else { return }
                if ok { self.send(["type": "start", "id": id]) }
                else { self.send(["type": "error", "id": id, "error": "not-allowed"]); self.endJS() }
            }
        case "stop":
            guard id == jsId else { return }
            finishSegment(restart: false)
            endJS()
        case "abort":
            guard id == jsId else { return }
            endJS()
        default: break
        }
    }

    private func endJS() {
        let id = jsId
        jsId = 0
        cancelTask()
        if !nativeMode { stopEngine() }
        if id != 0 { send(["type": "end", "id": id]) }
    }

    private func send(_ ev: [String: Any]) {
        DispatchQueue.main.async { self.onEvent?(ev) }
    }

    // MARK: arrière-plan
    func startNative() {
        if jsId != 0 { endJS() }
        nativeMode = true
        begin { ok in if !ok { self.nativeMode = false } }
    }
    func stopNative() {
        guard nativeMode else { return }
        nativeMode = false
        cancelTask()
        stopEngine()
    }

    // MARK: autorisations et micro
    private func authorize(_ done: @escaping (Bool) -> Void) {
        SFSpeechRecognizer.requestAuthorization { st in
            guard st == .authorized else { DispatchQueue.main.async { done(false) }; return }
            AVAudioApplication.requestRecordPermission { ok in DispatchQueue.main.async { done(ok) } }
        }
    }

    private func begin(_ done: @escaping (Bool) -> Void) {
        authorize { ok in
            guard ok else { return done(false) }
            do {
                try self.startEngine()
                self.newTask()
                done(true)
            } catch {
                done(false)
            }
        }
    }

    func configureSession() {
        let s = AVAudioSession.sharedInstance()
        try? s.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth, .mixWithOthers])
        try? s.setActive(true)
    }

    private func startEngine() throws {
        configureSession()
        if engine.isRunning { return }
        let input = engine.inputNode
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0 else { throw NSError(domain: "Jarvis", code: 1) }
        if !tapInstalled {
            input.installTap(onBus: 0, bufferSize: 1024, format: fmt) { [weak self] buf, _ in
                guard let self = self else { return }
                self.lock.lock(); let r = self.request; self.lock.unlock()
                r?.append(buf)
            }
            tapInstalled = true
        }
        engine.prepare()
        try engine.start()
    }

    private func stopEngine() {
        if engine.isRunning { engine.stop() }
        if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
    }

    // MARK: reconnaissance par phrases
    private func cancelTask() {
        silence?.invalidate(); silence = nil
        task?.cancel(); task = nil
        lock.lock(); request?.endAudio(); request = nil; lock.unlock()
    }

    private func newTask() {
        cancelTask()
        guard listening, let rec = recognizer, rec.isAvailable else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.taskHint = .dictation
        if rec.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        req.addsPunctuation = false
        lock.lock(); request = req; lock.unlock()
        lastText = ""; lastAlts = []; emitted = true
        task = rec.recognitionTask(with: req) { [weak self] res, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.lock.lock(); let same = self.request === req; self.lock.unlock()
                guard same else { return }
                if let res = res {
                    self.restarts = 0
                    let t = res.bestTranscription.formattedString
                    let alts = Array(res.transcriptions.prefix(3).map { $0.formattedString })
                    if !t.isEmpty && t != self.lastText { self.lastText = t; self.lastAlts = alts; self.emitted = false; self.partial() }
                    if res.isFinal { self.finishSegment(restart: true) }
                } else if err != nil {
                    // fin de session (silence, limite de temps…) : on relance si on écoute toujours
                    self.restarts += 1
                    let delay = min(Double(self.restarts) * 0.4, 4)
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { if self.listening { self.newTask() } }
                }
            }
        }
    }

    private func partial() {
        silence?.invalidate()
        silence = Timer.scheduledTimer(withTimeInterval: silenceDelay, repeats: false) { [weak self] _ in self?.finishSegment(restart: true) }
        if muted { return }
        if jsId != 0 { send(["type": "result", "id": jsId, "final": false, "alts": [lastText]]) }
        if nativeMode { onText?(lastText, false) }
    }

    /// Une phrase est finie (silence) : on l'envoie, puis on recommence une nouvelle phrase.
    private func finishSegment(restart: Bool) {
        silence?.invalidate(); silence = nil
        if !emitted && !lastText.isEmpty && !muted {
            emitted = true
            let alts = lastAlts.isEmpty ? [lastText] : lastAlts
            if jsId != 0 { send(["type": "result", "id": jsId, "final": true, "alts": alts]) }
            if nativeMode { let t = lastText; DispatchQueue.main.async { self.onText?(t, true) } }
        }
        emitted = true
        if restart && listening { newTask() }
    }
}
