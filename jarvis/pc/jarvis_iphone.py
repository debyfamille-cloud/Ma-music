"""
Pont iPhone ⇄ PC pour Mark LVIII.

Relie le Jarvis de l'iPhone (appli « Ma Musique / Jarvis ») au Jarvis du PC.
Les deux utilisent le même code de synchro (Réglages → Mes appareils sur l'iPhone).
Les messages passent par le relais gratuit ntfy.sh, chiffrés en AES-256-GCM avec
une clé tirée du code (PBKDF2, 150 000 tours) : sans le code, personne ne peut
les lire ni en fabriquer.

  iPhone → PC : « sur le PC, ouvre Chrome » → le Jarvis du PC le fait et répond.
  PC → iPhone : « envoie ça sur mon téléphone » → le texte arrive sur l'iPhone.

Installation : copier ce fichier dans le dossier plugins/ de Mark LVIII, relancer,
puis ⚙ → PLUGINS → « Pont iPhone » : coller le code de synchro et tester.
"""
import asyncio, base64, gc, hashlib, json, os, secrets, threading, time, zlib

try:
    import requests
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    _DEPS = True
except Exception:          # requests / cryptography sont dans requirements.txt
    _DEPS = False

NS = "iphone_bridge"
NTFY = "https://ntfy.sh/"
ME = "pc-" + secrets.token_hex(4)
DEV = "PC (Mark LVIII)"
MAX_AGE = 90               # un ordre plus vieux que ça est ignoré (pas de rejeu)
VERSION = "2026.12.16"
PLUGIN_ID = "jarvis_iphone"
PLUGIN_FILE = "jarvis_iphone.py"
PLUGIN_TITLE = "Pont iPhone"


def _cfg():
    try:
        from memory.config_manager import get_plugin_config
        return get_plugin_config(NS)
    except Exception:
        return {}


def _keys(code: str):
    clean = "".join(c for c in code.upper() if c.isalnum())
    raw = ("jarvis-sync|" + clean).encode()
    topic = "jrv" + hashlib.sha256(raw).digest()[:12].hex()
    key = hashlib.pbkdf2_hmac("sha256", raw, b"jarvis-sync-v1", 150000, 32)
    return clean, topic, key


def _pack(key: bytes, obj: dict) -> str:
    iv = os.urandom(12)
    ct = AESGCM(key).encrypt(iv, json.dumps(obj, ensure_ascii=False).encode(), None)
    return f"j1.0.{base64.b64encode(iv).decode()}.{base64.b64encode(ct).decode()}"


def _unpack(key: bytes, s: str):
    v, z, iv, ct = s.split(".")
    if v != "j1":
        return None
    data = AESGCM(key).decrypt(base64.b64decode(iv), base64.b64decode(ct), None)
    if z == "1":
        data = zlib.decompress(data, -15)
    return json.loads(data.decode("utf-8"))


_TV = None


def _tv_module():
    """Charge samsung_tv.py posé à côté de ce fichier (dossier plugins/)."""
    global _TV
    if _TV is not None:
        return _TV
    import importlib.util, sys
    mod = sys.modules.get("samsung_tv") or sys.modules.get("plugins.samsung_tv")
    if mod is None:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "samsung_tv.py")
        if not os.path.exists(path):
            return None
        spec = importlib.util.spec_from_file_location("jarvis_samsung_tv", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    _TV = mod
    return _TV


class _Bridge:
    def __init__(self):
        self.code = ""
        self.topic = ""
        self.key = b""
        self.seen = {}
        self.parts = {}
        self.pending = {}          # id de l'ordre -> heure limite pour renvoyer les réponses
        self.status = "Pas encore relié."
        self._jarvis = None
        self._hooked = False

    # ── envoi ──────────────────────────────────────────────────────────
    def send(self, obj: dict) -> bool:
        if not self.key:
            return False
        obj = {**obj, "from": ME, "dev": DEV, "ts": int(time.time() * 1000)}
        body = _pack(self.key, obj)
        try:
            if len(body) <= 3900:
                return requests.post(NTFY + self.topic, data=body.encode(), timeout=10).ok
            pid = secrets.token_hex(3)
            chunks = [body[i:i + 3800] for i in range(0, len(body), 3800)][:8]
            for i, c in enumerate(chunks):
                if not requests.post(NTFY + self.topic, data=f"jp.{pid}.{i}.{len(chunks)}.{c}".encode(), timeout=10).ok:
                    return False
            return True
        except Exception:
            return False

    # ── le Jarvis du PC ────────────────────────────────────────────────
    def jarvis(self):
        if self._jarvis is not None:
            return self._jarvis
        for o in gc.get_objects():
            try:
                if type(o).__name__ == "JarvisLive" and hasattr(o, "session"):
                    self._jarvis = o
                    break
            except Exception:
                pass
        if self._jarvis is not None and not self._hooked:
            self._hook(self._jarvis)
        return self._jarvis

    def _hook(self, j):
        """Renvoie à l'iPhone ce que le Jarvis du PC répond après un ordre venu de lui."""
        ui = getattr(j, "ui", None)
        orig = getattr(ui, "write_log", None)
        if not callable(orig):
            return
        bridge = self

        def write_log(text, *a, **k):
            r = orig(text, *a, **k)
            try:
                name = getattr(j, "_asst_name", "JARVIS") or "JARVIS"
                if isinstance(text, str) and text.startswith(name + ": ") and bridge.pending:
                    now = time.time()
                    for cid, until in list(bridge.pending.items()):
                        if until < now:
                            bridge.pending.pop(cid, None)
                    if bridge.pending:
                        cid = max(bridge.pending, key=bridge.pending.get)
                        reply = text[len(name) + 2:].strip()
                        threading.Thread(target=bridge.send, args=({"t": "pcres", "id": cid, "text": reply[:1500]},), daemon=True).start()
            except Exception:
                pass
            return r

        ui.write_log = write_log
        self._hooked = True

    def run_command(self, cid: str, text: str):
        j = self.jarvis()
        if j is None:
            return self.send({"t": "pcres", "id": cid, "ok": False, "text": "Le Jarvis du PC démarre encore, réessaie dans un instant."})
        try:
            from core import inputlock
            if inputlock.held():
                return self.send({"t": "pcres", "id": cid, "ok": False, "text": "Le PC est verrouillé (Face Lock)."})
        except Exception:
            pass
        for _ in range(80):
            if getattr(j, "session", None) and getattr(j, "_loop", None):
                break
            time.sleep(0.1)
        if not getattr(j, "session", None):
            return self.send({"t": "pcres", "id": cid, "ok": False, "text": "Le Jarvis du PC n'est pas connecté à Gemini pour le moment."})
        try:
            if getattr(j, "_wake_enabled", False) and not getattr(j, "_awake", True):
                j.wake(reason="ordre de l'iPhone")
        except Exception:
            pass
        self.pending[cid] = time.time() + 45
        try:
            j.ui.write_log(f"[iPhone]: {text}")
        except Exception:
            pass
        asyncio.run_coroutine_threadsafe(
            j.session.send_client_content(
                turns={"role": "user", "parts": [{"text": f"(Ordre envoyé depuis l'iPhone de l'utilisateur) {text}"}]},
                turn_complete=True),
            j._loop)

    def run_tv(self, cid: str, action: str, value: str):
        """Ordre « télé » venu de l'iPhone : on passe directement par le plugin Télé Samsung, sans Gemini."""
        tv = _tv_module()
        if tv is None:
            return self.send({"t": "pcres", "id": cid, "ok": False, "text": "Le plugin Télé Samsung (samsung_tv.py) n'est pas dans le dossier plugins du PC."})
        try:
            res = tv.control(action, value)
        except Exception as e:
            res = f"Erreur télé : {type(e).__name__}"
        self.send({"t": "pcres", "id": cid, "ok": True, "text": res})

    # ── réception ──────────────────────────────────────────────────────
    def on_message(self, s: str):
        if s.startswith("jp."):
            _, pid, i, n = s.split(".", 4)[:4]
            data = s[len(f"jp.{pid}.{i}.{n}."):]
            p = self.parts.setdefault(pid, {"n": int(n), "got": {}, "t": time.time()})
            p["got"][int(i)] = data
            if len(p["got"]) < p["n"]:
                return
            s = "".join(p["got"][k] for k in sorted(p["got"]))
            self.parts.pop(pid, None)
        try:
            o = _unpack(self.key, s)
        except Exception:
            return                              # pas notre code : ignoré
        if not isinstance(o, dict) or o.get("from") == ME:
            return
        t, cid = o.get("t"), str(o.get("id") or "")
        if t not in ("pc", "pcping", "tv"):
            return
        if abs(time.time() * 1000 - float(o.get("ts") or 0)) > MAX_AGE * 1000 or not cid or cid in self.seen:
            return
        self.seen[cid] = time.time()
        if len(self.seen) > 500:
            self.seen = dict(sorted(self.seen.items(), key=lambda x: x[1])[-200:])
        if t == "pcping":
            j = self.jarvis()
            return self.send({"t": "pcpong", "id": cid, "name": getattr(j, "_asst_name", "JARVIS") if j else "JARVIS", "ready": bool(j and getattr(j, "session", None))})
        if not _cfg().get("allow_commands", True):
            return self.send({"t": "pcres", "id": cid, "ok": False, "text": "Les ordres depuis l'iPhone sont désactivés dans les réglages du PC."})
        if t == "tv":
            threading.Thread(target=self.run_tv, args=(cid, str(o.get("action") or ""), str(o.get("value") or "")[:300]), daemon=True).start()
            return
        text = str(o.get("text") or "").strip()[:800]
        if text:
            threading.Thread(target=self.run_command, args=(cid, text), daemon=True).start()

    def loop(self):
        while True:
            code = str(_cfg().get("code") or "").strip()
            if len("".join(c for c in code if c.isalnum())) < 10:
                self.status = "Colle le code de synchro de ton iPhone."
                self.key = b""
                time.sleep(5)
                continue
            if code != self.code:
                self.code, self.topic, self.key = code, *_keys(code)[1:]
            try:
                with requests.get(NTFY + self.topic + "/json", stream=True, timeout=(10, 70)) as r:
                    self.status = "🟢 Relié à l'iPhone."
                    for line in r.iter_lines(decode_unicode=True):
                        if str(_cfg().get("code") or "").strip() != self.code:
                            break                       # code changé : on se reconnecte
                        if not line:
                            continue
                        try:
                            m = json.loads(line)
                        except Exception:
                            continue
                        if m.get("event") == "message" and m.get("message"):
                            self.on_message(m["message"])
            except Exception as e:
                self.status = f"🟠 Relais injoignable, nouvel essai… ({type(e).__name__})"
                time.sleep(8)


_BRIDGE = _Bridge()
if _DEPS and not os.environ.get("JARVIS_BRIDGE_NO_THREAD"):
    threading.Thread(target=_BRIDGE.loop, name="iphone-bridge", daemon=True).start()


def _test(values: dict):
    if not _DEPS:
        return False, "Il manque requests ou cryptography (pip install -r requirements.txt)."
    code = str(values.get("code") or "").strip()
    if len("".join(c for c in code if c.isalnum())) < 10:
        return False, "Le code doit faire au moins 10 caractères (le même que sur l'iPhone)."
    _, topic, key = _keys(code)
    _BRIDGE.code, _BRIDGE.topic, _BRIDGE.key = code, topic, key
    ok = _BRIDGE.send({"t": "pcmsg", "text": "Le PC est relié. Dites « sur le PC » suivi d'un ordre."})
    return (True, "Message de test envoyé : regarde ton iPhone.") if ok else (False, "Impossible de joindre ntfy.sh.")



# ── mise à jour automatique ─────────────────────────────────────────────────
# Au lancement (puis toutes les 12 h), le plugin regarde s'il existe une version
# plus récente sur le dépôt GitHub de Ma Musique. Si oui, il vérifie qu'elle est
# complète et sans erreur, garde l'ancienne en .bak, puis la remplace.
# Elle est active au prochain lancement de Jarvis. Désactivable dans les réglages.
UPDATE_URL = "https://raw.githubusercontent.com/debyfamille-cloud/Ma-music/main/jarvis/pc/" + PLUGIN_FILE
UPDATE_STATUS = ""


def _remote_version(src: str) -> str:
    for line in src.splitlines()[:80]:
        if line.startswith("VERSION = "):
            return line.split("=", 1)[1].strip().strip("\"'")
    return ""


def _update_once() -> str:
    import urllib.request
    me = os.path.abspath(__file__)
    req = urllib.request.Request(UPDATE_URL + "?t=" + str(int(time.time())), headers={"User-Agent": "MarkLVIII-plugin", "Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=20) as r:
        data = r.read(1_000_001)
    if len(data) > 1_000_000:
        return "fichier distant trop gros, ignoré"
    src = data.decode("utf-8")
    new = _remote_version(src)
    if not new or new <= VERSION:
        return f"à jour (version {VERSION})"
    if f'PLUGIN_ID = "{PLUGIN_ID}"' not in src or "PLUGIN = {" not in src or "def run(" not in src:
        return "fichier distant invalide, ignoré"
    compile(src, me, "exec")          # refuse un fichier avec une erreur de syntaxe
    with open(me, "rb") as f:
        old = f.read()
    with open(me + ".bak", "wb") as f:
        f.write(old)
    tmp = me + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, me)
    return f"mis à jour {VERSION} → {new} : relance Jarvis pour l'activer"


def _auto_update_loop():
    global UPDATE_STATUS
    time.sleep(15)
    while True:
        if _cfg().get("auto_update", True) is not False and not os.environ.get("JARVIS_NO_AUTOUPDATE"):
            try:
                UPDATE_STATUS = _update_once()
            except Exception as e:
                UPDATE_STATUS = f"vérification impossible ({type(e).__name__})"
            print(f"[{PLUGIN_TITLE}] mise à jour : {UPDATE_STATUS}", flush=True)
            if UPDATE_STATUS.startswith("mis à jour"):
                return
        time.sleep(12 * 3600)


threading.Thread(target=_auto_update_loop, name=PLUGIN_ID + "-update", daemon=True).start()


# ── Anti-sommeil ─────────────────────────────────────────────────────────
# Mark LVIII s'endort tout seul après 2 min sans parole (mode « Hey Jarvis »).
# Ce réglage enlève ce délai : une fois réveillé, Jarvis reste réveillé
# (le bouton « SLEEP NOW » marche toujours si on veut l'endormir à la main).
def _no_sleep_loop():
    default = None
    while True:
        try:
            j = _BRIDGE.jarvis()
            if j is not None and hasattr(j, "_wake_sleep_timeout"):
                if default is None:
                    t = j._wake_sleep_timeout
                    default = t if t != float("inf") else 120.0
                want = float("inf") if _cfg().get("no_sleep", True) is not False else default
                if j._wake_sleep_timeout != want:
                    j._wake_sleep_timeout = want
                    print(f"[{PLUGIN_TITLE}] mise en veille auto : {'désactivée' if want == float('inf') else 'réactivée'}", flush=True)
        except Exception:
            pass
        time.sleep(5)


threading.Thread(target=_no_sleep_loop, name=PLUGIN_ID + "-nosleep", daemon=True).start()

PLUGIN = {
    "name": "send_to_iphone",
    "description": (
        "Envoie un message ou un texte sur l'iPhone de l'utilisateur (son Jarvis iPhone le lit à voix haute). "
        "À utiliser quand il dit « envoie ça sur mon téléphone / mon iPhone », « préviens-moi sur mon téléphone », "
        "« mets ça sur mon iPhone ». Ne sert PAS à envoyer un SMS ou un WhatsApp à quelqu'un d'autre (utiliser send_message)."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {"text": {"type": "STRING", "description": "Le texte à afficher et lire sur l'iPhone"}},
        "required": ["text"],
    },
}

PLUGIN_SETTINGS = {
    "namespace": NS,
    "title": "Pont iPhone (Jarvis iPhone)",
    "fields": [
        {"key": "code", "label": "Code de synchro (le même que sur l'iPhone)", "type": "password", "placeholder": "JRV-XXXX-XXXX-XXXX"},
        {"key": "allow_commands", "label": "Accepter les ordres venant de l'iPhone", "type": "toggle", "default": True},
        {"key": "no_sleep", "label": "Empêcher Jarvis de s'endormir tout seul", "type": "toggle", "default": True},
        {"key": "auto_update", "label": "Mises à jour automatiques du plugin", "type": "toggle", "default": True},
    ],
    "action": {"label": "TESTER", "run": _test},
}


def run(parameters: dict, player=None, session_memory=None) -> str:
    text = str((parameters or {}).get("text") or "").strip()
    if not text:
        return "Que dois-je envoyer sur votre iPhone ?"
    if not _DEPS:
        return "Il manque une bibliothèque Python pour joindre l'iPhone."
    if not _BRIDGE.key:
        return "Le pont iPhone n'est pas configuré : collez le code de synchro dans les réglages des plugins."
    ok = _BRIDGE.send({"t": "pcmsg", "text": text[:1500]})
    return "C'est envoyé sur votre iPhone." if ok else "Je n'ai pas réussi à joindre votre iPhone."
