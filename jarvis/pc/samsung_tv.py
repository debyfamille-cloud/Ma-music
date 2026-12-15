"""
Télé Samsung (Smart TV Tizen, modèles 2016 et plus récents) pour Mark LVIII.

Le Jarvis du PC (et celui de l'iPhone, par le Pont iPhone) peut :
allumer / éteindre la télé, changer le volume, couper le son, changer de chaîne,
ouvrir Netflix, YouTube, Disney+, Prime Video, Spotify…, appuyer sur une touche
de la télécommande, ouvrir une page web sur la télé.

Tout se passe sur le Wi-Fi de la maison, directement entre le PC et la télé
(API officielle « remote control » des TV Samsung, ports 8001/8002).
Aucune bibliothèque à installer : seulement Python.

Installation : copier ce fichier dans le dossier plugins/ de Mark LVIII, relancer,
puis ⚙ → PLUGINS → « Télé Samsung » → CHERCHER / TESTER, et accepter sur la télé.
"""
import base64, json, os, re, socket, ssl, struct, threading, time, urllib.request

NS = "samsung_tv"
NAME = "Jarvis"
_LOCK = threading.Lock()
VERSION = "2026.12.15"
PLUGIN_ID = "samsung_tv"
PLUGIN_FILE = "samsung_tv.py"
PLUGIN_TITLE = "Télé Samsung"

# Identifiants d'applis Tizen les plus courants
APPS = {
    "netflix": "3201907018807", "youtube": "111299001912", "disney": "3201901017640",
    "prime": "3201910019365", "amazon": "3201910019365", "spotify": "3201606009684",
    "twitch": "3202203026841", "apple tv": "3201807016597", "deezer": "3201608010191",
    "canal": "3201707014489", "molotov": "3201611011005", "tf1": "3201602007865",
    "france tv": "3201707014464", "arte": "3201609010598", "plex": "3201512006963",
    "internet": "org.tizen.browser", "navigateur": "org.tizen.browser", "browser": "org.tizen.browser",
}
KEYS = {
    "volume_up": "KEY_VOLUP", "volume_down": "KEY_VOLDOWN", "mute": "KEY_MUTE",
    "channel_up": "KEY_CHUP", "channel_down": "KEY_CHDOWN", "power_off": "KEY_POWER",
    "home": "KEY_HOME", "back": "KEY_RETURN", "source": "KEY_SOURCE", "menu": "KEY_MENU",
    "play": "KEY_PLAY", "pause": "KEY_PAUSE", "stop": "KEY_STOP", "ok": "KEY_ENTER", "enter": "KEY_ENTER",
    "up": "KEY_UP", "down": "KEY_DOWN", "left": "KEY_LEFT", "right": "KEY_RIGHT",
    "forward": "KEY_FF", "rewind": "KEY_REWIND", "guide": "KEY_GUIDE", "info": "KEY_INFO", "exit": "KEY_EXIT",
}


def _cfg():
    try:
        from memory.config_manager import get_plugin_config
        return dict(get_plugin_config(NS) or {})
    except Exception:
        return {}


def _save(**kv):
    try:
        from memory.config_manager import save_plugin_config
        c = _cfg()
        c.update(kv)
        save_plugin_config(NS, c)
    except Exception:
        pass


# ── découverte sur le Wi-Fi (SSDP) ──────────────────────────────────────────
def discover(timeout=3.0):
    msg = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\n"
           "ST: urn:samsung.com:device:RemoteControlReceiver:1\r\n\r\n").encode()
    found = []
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        s.settimeout(timeout)
        s.sendto(msg, ("239.255.255.250", 1900))
        end = time.time() + timeout
        while time.time() < end:
            try:
                _, (ip, _) = s.recvfrom(2048)
            except socket.timeout:
                break
            if ip not in found:
                found.append(ip)
    except Exception:
        pass
    finally:
        s.close()
    for ip in found:                       # garde celles qui répondent comme une TV Samsung
        if info(ip):
            return ip
    return ""


def info(ip):
    try:
        with urllib.request.urlopen(f"http://{ip}:8001/api/v2/", timeout=3) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception:
        return None


# ── mini client WebSocket (sans bibliothèque) ──────────────────────────────
class _WS:
    def __init__(self, ip, token):
        q = "name=" + base64.b64encode(NAME.encode()).decode() + (f"&token={token}" if token else "")
        raw = socket.create_connection((ip, 8002), timeout=8)
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE          # certificat auto-signé de la télé, réseau local
        self.s = ctx.wrap_socket(raw, server_hostname=ip)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f"GET /api/v2/channels/samsung.remote.control?{q} HTTP/1.1\r\nHost: {ip}:8002\r\n"
                        f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                        f"Sec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            c = self.s.recv(1)
            if not c:
                raise ConnectionError("connexion refusée")
            head += c
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise ConnectionError(head.split(b"\r\n", 1)[0].decode(errors="replace"))

    def _read(self, n):
        b = b""
        while len(b) < n:
            c = self.s.recv(n - len(b))
            if not c:
                raise ConnectionError("fermé")
            b += c
        return b

    def recv(self):
        h = self._read(2)
        ln = h[1] & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", self._read(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", self._read(8))[0]
        if h[1] & 0x80:
            self._read(4)
        data = self._read(ln)
        return data.decode("utf-8", "replace") if h[0] & 0x0F == 1 else ""

    def send(self, obj):
        p = json.dumps(obj).encode()
        m = os.urandom(4)
        hdr = bytes([0x81])
        if len(p) < 126:
            hdr += bytes([0x80 | len(p)])
        elif len(p) < 65536:
            hdr += bytes([0x80 | 126]) + struct.pack(">H", len(p))
        else:
            hdr += bytes([0x80 | 127]) + struct.pack(">Q", len(p))
        self.s.sendall(hdr + m + bytes(b ^ m[i % 4] for i, b in enumerate(p)))

    def close(self):
        try:
            self.s.close()
        except Exception:
            pass


def _session(ip, wait_s=30):
    """Ouvre la liaison. La 1re fois, la télé demande d'autoriser « Jarvis » : il faut accepter."""
    ws = _WS(ip, _cfg().get("token") or "")
    ws.s.settimeout(wait_s)
    end = time.time() + wait_s
    while time.time() < end:
        m = json.loads(ws.recv() or "{}")
        ev = m.get("event")
        if ev == "ms.channel.connect":
            tok = (m.get("data") or {}).get("token")
            if tok and tok != _cfg().get("token"):
                _save(token=str(tok))
            return ws
        if ev == "ms.channel.unauthorized":
            ws.close()
            raise PermissionError("refusé sur la télé")
    ws.close()
    raise TimeoutError("pas de réponse de la télé (accepte « Jarvis » sur l'écran de la télé)")


def _keys(ip, keys, gap=0.18):
    ws = _session(ip)
    try:
        for k in keys:
            ws.send({"method": "ms.remote.control", "params": {"Cmd": "Click", "DataOfCmd": k, "Option": "false", "TypeOfRemote": "SendRemoteKey"}})
            time.sleep(gap)
    finally:
        time.sleep(0.2)
        ws.close()


def _launch(ip, app_id, url=""):
    if not url:                               # le plus simple : l'API REST de la télé
        try:
            req = urllib.request.Request(f"http://{ip}:8001/api/v2/applications/{app_id}", method="POST", data=b"")
            with urllib.request.urlopen(req, timeout=5):
                return
        except Exception:
            pass
    ws = _session(ip)
    try:
        native = app_id.startswith("org.tizen")
        ws.send({"method": "ms.channel.emit", "params": {"event": "ed.apps.launch", "to": "host", "data": {
            "appId": app_id, "action_type": "NATIVE_LAUNCH" if native else "DEEP_LINK", **({"metaTag": url} if url else {})}}})
        time.sleep(0.4)
    finally:
        ws.close()


def _wol(mac):
    m = re.sub(r"[^0-9a-fA-F]", "", mac or "")
    if len(m) != 12:
        return False
    pkt = b"\xff" * 6 + bytes.fromhex(m) * 16
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for port in (9, 7):
            s.sendto(pkt, ("255.255.255.255", port))
        return True
    except Exception:
        return False
    finally:
        s.close()


def _ip():
    ip = str(_cfg().get("ip") or "").strip()
    if ip:
        return ip
    ip = discover()
    if ip:
        _save(ip=ip)
    return ip


def control(action: str, value="") -> str:
    """Point d'entrée commun : le Jarvis du PC (run) et l'iPhone (Pont iPhone)."""
    a = re.sub(r"[\s-]+", "_", str(action or "").strip().lower())
    v = str(value if value is not None else "").strip()
    with _LOCK:
        ip = _ip()
        if not ip:
            return "Je ne trouve pas la télé Samsung sur le Wi-Fi. Allume-la et vérifie qu'elle est sur le même réseau que le PC, ou mets son adresse IP dans les réglages du plugin."
        st = info(ip)
        if st:
            mac = (st.get("device") or {}).get("wifiMac")
            if mac and mac != _cfg().get("mac"):
                _save(mac=mac)
        on = bool(st) and (st.get("device") or {}).get("PowerState", "on") == "on"
        try:
            if a in ("power_on", "on", "allume"):
                if on:
                    return "La télé est déjà allumée."
                if _wol(_cfg().get("mac")):
                    return "J'allume la télé."
                return "Je ne peux pas l'allumer à distance : allume-la une fois à la main pour que je retienne son adresse, et active « Allumer avec mobile » dans ses réglages."
            if not on:
                return "La télé est éteinte (ou en veille)."
            if a in ("power_off", "off", "eteins"):
                _keys(ip, ["KEY_POWER"])
                return "J'éteins la télé."
            if a in ("volume_up", "volume_down"):
                n = max(1, min(20, int(re.sub(r"\D", "", v) or 3)))
                _keys(ip, [KEYS[a]] * n, 0.12)
                return f"Volume {'monté' if a == 'volume_up' else 'baissé'} de {n}."
            if a == "channel":
                digits = re.sub(r"\D", "", v)
                if not digits:
                    return "Quelle chaîne ?"
                _keys(ip, [f"KEY_{d}" for d in digits] + ["KEY_ENTER"])
                return f"Chaîne {digits}."
            if a in ("app", "open_app", "launch"):
                k = v.lower()
                app_id = APPS.get(k) or next((i for n, i in APPS.items() if n in k), None)
                if not app_id:
                    return f"Je ne connais pas l'appli « {v} » sur la télé. Je connais : Netflix, YouTube, Disney+, Prime Video, Spotify, Twitch, Apple TV, Deezer, Canal+, TF1, France TV, Arte, Plex."
                _launch(ip, app_id)
                return f"J'ouvre {v} sur la télé."
            if a in ("open_url", "url", "web"):
                if not re.match(r"^https?://", v):
                    v = "https://www.google.com/search?q=" + urllib.request.quote(v)
                _launch(ip, "org.tizen.browser", v)
                return "C'est ouvert sur la télé."
            if a in ("youtube_search", "youtube"):
                _launch(ip, "org.tizen.browser", "https://m.youtube.com/results?search_query=" + urllib.request.quote(v))
                return f"Je cherche « {v} » sur YouTube, sur la télé."
            if a == "key":
                k = v.upper().replace(" ", "_")
                k = KEYS.get(v.lower(), k if k.startswith("KEY_") else "KEY_" + k)
                _keys(ip, [k])
                return "C'est fait."
            if a in KEYS:
                _keys(ip, [KEYS[a]])
                return "C'est fait."
            return f"Action inconnue pour la télé : {action}."
        except PermissionError:
            return "La télé a refusé : sur la télé, autorise « Jarvis » (Réglages → Général → Gestionnaire de périphériques externes)."
        except Exception as e:
            return f"La télé ne répond pas ({type(e).__name__}). Vérifie qu'elle est allumée et sur le même Wi-Fi."


def _test(values: dict):
    ip = str(values.get("ip") or "").strip()
    if not ip:
        ip = discover()
        if not ip:
            return False, "Aucune télé Samsung trouvée. Allume-la (même Wi-Fi que le PC) ou écris son adresse IP."
    st = info(ip)
    if not st:
        return False, f"Rien ne répond à {ip}. La télé est-elle allumée ?"
    _save(ip=ip, mac=(st.get("device") or {}).get("wifiMac") or _cfg().get("mac", ""))
    try:
        ws = _session(ip)
        ws.close()
    except Exception as e:
        return False, f"Télé trouvée ({ip}) mais pas autorisée : accepte « Jarvis » sur l'écran de la télé puis reteste. ({e})"
    name = (st.get("device") or {}).get("name") or (st.get("name") or "TV Samsung")
    return True, f"Relié à {name} ({ip})."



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

PLUGIN = {
    "name": "samsung_tv",
    "description": (
        "Commande la télé Samsung de la maison : allumer, éteindre, volume, muet, chaîne, ouvrir une appli "
        "(Netflix, YouTube, Disney+, Prime Video, Spotify…), touche de télécommande, ouvrir une page web ou une recherche YouTube sur la télé. "
        "À utiliser pour « allume la télé », « mets Netflix sur la télé », « monte le son de la télé », « mets la 6 »."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {"type": "STRING", "description": "power_on, power_off, volume_up, volume_down, mute, channel, channel_up, channel_down, app, youtube_search, open_url, key, home, back, play, pause, source, ok, up, down, left, right"},
            "value": {"type": "STRING", "description": "selon l'action : nombre de crans, numéro de chaîne, nom de l'appli, recherche, adresse, ou nom de touche"},
        },
        "required": ["action"],
    },
}

PLUGIN_SETTINGS = {
    "namespace": NS,
    "title": "Télé Samsung",
    "fields": [
        {"key": "ip", "label": "Adresse IP de la télé (vide = la chercher toute seule)", "type": "text", "placeholder": "192.168.1.42"},
        {"key": "auto_update", "label": "Mises à jour automatiques du plugin", "type": "toggle", "default": True},
    ],
    "action": {"label": "CHERCHER / TESTER", "run": _test},
}


def run(parameters: dict, player=None, session_memory=None) -> str:
    p = parameters or {}
    return control(p.get("action", ""), p.get("value", ""))
