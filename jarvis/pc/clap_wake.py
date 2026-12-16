"""
Réveil par claps 👏👏 pour Mark LVIII.

Tape deux fois dans tes mains :
  • Jarvis est ouvert mais endormi (mode « Hey Jarvis ») → il se réveille.
  • Jarvis est fermé → il se lance tout seul (option activée de base) :
    un petit « guetteur » démarre avec Windows, écoute le micro et lance
    Mark LVIII quand il entend les 2 claps. Dès que Jarvis tourne, le guetteur
    lâche le micro et c'est ce plugin qui prend le relais.

Ça ne marche pas quand le PC est éteint ou en veille : le micro est coupé.

Installation : copier ce fichier dans le dossier plugins/ de Mark LVIII, relancer.
Réglages : ⚙ → PLUGIN SETTINGS → « Réveil par claps ».
Rien n'est enregistré ni envoyé : le son est analysé en direct puis oublié.
"""
import gc, os, socket, subprocess, sys, tempfile, threading, time

try:
    import numpy as np
    import sounddevice as sd
    _DEPS = True
except Exception:          # numpy / sounddevice sont dans requirements.txt de Mark LVIII
    _DEPS = False

NS = "clap_wake"
VERSION = "2026.12.16"
PLUGIN_ID = "clap_wake"
PLUGIN_FILE = "clap_wake.py"
PLUGIN_TITLE = "Réveil par claps"

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                          # dossier Mark-LVIII-main
ALIVE = os.path.join(tempfile.gettempdir(), "jarvis_clap_alive")
LOGF = os.path.join(tempfile.gettempdir(), "jarvis_clap.log")
LAUNCHER_PORT = 47653                                 # verrou : un seul guetteur à la fois
STARTUP_NAME = "Jarvis-claps.cmd"


def _log(msg: str):
    line = time.strftime("%H:%M:%S ") + f"[{PLUGIN_TITLE}] {msg}"
    try:
        if sys.stdout:
            print(line, flush=True)
    except Exception:
        pass
    try:
        if os.path.exists(LOGF) and os.path.getsize(LOGF) > 200_000:
            os.remove(LOGF)
        with open(LOGF, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def _cfg():
    try:
        if ROOT not in sys.path:
            sys.path.insert(0, ROOT)
        from memory.config_manager import get_plugin_config
        return get_plugin_config(NS) or {}
    except Exception:
        return {}


def _sens() -> int:
    try:
        return max(1, min(10, int(str(_cfg().get("sensitivity") or "5").strip())))
    except Exception:
        return 5


# ── détecteur de double clap ───────────────────────────────────────────────
class ClapDetector:
    """Reçoit le son par petits blocs de 20 ms et dit quand il entend 2 claps.

    Un clap = un son très bref : il monte d'un coup bien au-dessus du bruit
    de la pièce, puis retombe en moins de ~0,15 s. Une voix, de la musique ou
    un bruit long ne passent pas ce test. Il faut ensuite un 2e clap entre
    0,12 et 0,8 s après le 1er, puis un petit silence (pas de 3e clap).
    """
    BLOCK = 0.02

    def __init__(self, sens: int = 5):
        self.set_sens(sens)
        self.bg = 0.003            # bruit de fond (moyenne lente)
        self.prev = 0.0            # énergie du bloc précédent
        self.t = 0.0               # temps écoulé (s)
        self.pending = None        # clap en cours de vérification : (t, énergie)
        self.claps = []            # heures des claps validés
        self.cool = 0.0            # pas de nouveau déclenchement avant…
        self.peak_max = 0.0

    def set_sens(self, sens: int):
        s = max(1, min(10, int(sens)))
        self.ratio = 30 - 2.2 * s               # 5 → 19× le bruit de fond
        self.pmin = 0.34 - 0.03 * s             # 5 → crête mini 0.19

    def reset(self):
        self.pending, self.claps = None, []

    def feed(self, x) -> bool:
        x = np.asarray(x, dtype=np.float32).reshape(-1)
        if x.size == 0:
            return False
        dt = x.size / self.sr if hasattr(self, "sr") else self.BLOCK
        self.t += dt
        peak = float(np.max(np.abs(x)))
        rms = float(np.sqrt(np.mean(x * x)) + 1e-9)
        self.peak_max = max(self.peak_max, peak)
        fired = False

        # 1) un clap en attente : retombe-t-il assez vite ?
        if self.pending is not None:
            t0, e0 = self.pending
            if rms > e0:
                self.pending = (t0, rms)         # le clap peut finir de monter sur le bloc suivant
            elif rms < e0 * 0.3:
                self.pending = None
                self.claps.append(t0)
            elif self.t - t0 > 0.16:
                self.pending = None              # trop long : voix, musique, objet qui tombe…
                self.claps = []
        # 2) nouveau clap ?
        if (self.pending is None and peak > max(self.pmin, self.bg * self.ratio)
                and self.prev < rms * 0.35):
            self.pending = (self.t, rms)
        # 3) logique du double clap
        if self.claps:
            last = self.claps[-1]
            if len(self.claps) >= 3:
                self.claps = []                  # 3 claps ou plus : ce n'est pas le signal
            elif len(self.claps) == 2:
                gap = self.claps[1] - self.claps[0]
                if not (0.12 <= gap <= 0.8):
                    self.claps = [self.claps[1]]
                elif self.t - last > 0.3 and self.pending is None:
                    self.claps = []
                    if self.t >= self.cool:
                        self.cool = self.t + 2.0
                        fired = True
            elif self.t - last > 0.8:
                self.claps = []
        # bruit de fond : suit vite quand ça baisse, lentement quand ça monte
        if self.pending is None:
            a = 0.2 if rms < self.bg else 0.02
            self.bg = max(0.0015, min(0.2, self.bg + a * (rms - self.bg)))
        self.prev = rms
        return fired


class Listener:
    """Ouvre le micro et appelle on_double() à chaque double clap."""

    def __init__(self, on_double, muted=lambda: False):
        self.on_double, self.muted = on_double, muted
        self.det = ClapDetector(_sens())
        self.stream = None
        self._quiet_until = 0.0

    def start(self):
        if self.stream is not None:
            return
        info = sd.query_devices(kind="input")
        sr = int(info.get("default_samplerate") or 44100)
        self.det.sr = sr
        self.stream = sd.InputStream(samplerate=sr, channels=1, dtype="float32",
                                     blocksize=int(sr * ClapDetector.BLOCK), callback=self._cb)
        self.stream.start()

    def stop(self):
        s, self.stream = self.stream, None
        if s is not None:
            try:
                s.stop(); s.close()
            except Exception:
                pass

    def _cb(self, data, frames, t, status):
        try:
            if self.muted():                       # Jarvis parle : on n'écoute pas son haut-parleur
                self._quiet_until = time.monotonic() + 0.6
                self.det.reset()
                return
            if time.monotonic() < self._quiet_until:
                return
            if self.det.feed(data[:, 0]):
                threading.Thread(target=self.on_double, daemon=True).start()
        except Exception:
            pass


# ── côté Jarvis (plugin chargé par Mark LVIII) ─────────────────────────────
_J = None


def _jarvis():
    global _J
    if _J is not None:
        return _J
    for o in gc.get_objects():
        try:
            if type(o).__name__ == "JarvisLive" and hasattr(o, "session"):
                _J = o
                break
        except Exception:
            pass
    return _J


def _speaking() -> bool:
    j = _J
    return bool(j is not None and getattr(j, "_is_speaking", False))


def _wake_jarvis(reason="clap clap 👏👏") -> str:
    j = _jarvis()
    if j is None:
        return "Jarvis pas encore prêt."
    if getattr(j, "_wake_enabled", False) and not getattr(j, "_awake", True):
        j.wake(reason=reason)
        return "réveillé"
    try:
        j.ui.write_log("SYS: 👏👏 Je suis déjà réveillé, Monsieur.")
    except Exception:
        pass
    return "déjà réveillé"


def _on_double_in_jarvis():
    if _cfg().get("enabled", True) is False:
        return
    _log("double clap entendu → " + _wake_jarvis())


def _startup_dir() -> str:
    return os.path.join(os.environ.get("APPDATA", ""), "Microsoft", "Windows", "Start Menu", "Programs", "Startup")


def _pythonw() -> str:
    w = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
    return w if os.path.exists(w) else sys.executable


def _launcher_running() -> bool:
    s = socket.socket()
    try:
        s.bind(("127.0.0.1", LAUNCHER_PORT))
        return False
    except OSError:
        return True
    finally:
        s.close()


def _sync_launcher():
    """Installe / enlève le guetteur qui démarre avec Windows, selon le réglage."""
    if os.name != "nt" or not os.environ.get("APPDATA"):
        return
    path = os.path.join(_startup_dir(), STARTUP_NAME)
    want = _cfg().get("enabled", True) is not False and _cfg().get("launch_when_closed", True) is not False
    try:
        if want:
            content = f'@echo off\r\nstart "" "{_pythonw()}" "{os.path.abspath(__file__)}" --launcher\r\n'
            old = open(path, encoding="utf-8").read() if os.path.exists(path) else ""
            if old != content:
                os.makedirs(_startup_dir(), exist_ok=True)
                with open(path, "w", encoding="utf-8") as f:
                    f.write(content)
                _log("guetteur ajouté au démarrage de Windows")
            if not _launcher_running():
                subprocess.Popen([_pythonw(), os.path.abspath(__file__), "--launcher"], cwd=ROOT,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        elif os.path.exists(path):
            os.remove(path)
            _log("guetteur retiré du démarrage de Windows")
    except Exception as e:
        _log(f"guetteur : {type(e).__name__}: {e}")


def _plugin_loop():
    lis = None
    woke_on_start = not os.environ.get("JARVIS_CLAP_WAKE_ON_START")
    last_sync = 0.0
    while True:
        try:
            with open(ALIVE, "w") as f:           # « Jarvis tourne » → le guetteur lâche le micro
                f.write(str(os.getpid()))
        except Exception:
            pass
        if time.time() - last_sync > 30:
            last_sync = time.time()
            _sync_launcher()
        on = _cfg().get("enabled", True) is not False
        if not woke_on_start and _jarvis() is not None:
            woke_on_start = True                  # lancé par les claps : on le réveille direct
            time.sleep(3)
            _log("lancé par claps → " + _wake_jarvis("lancé par claps 👏👏"))
        try:
            if on and lis is None and _jarvis() is not None:
                time.sleep(1.5)                   # laisse le guetteur fermer le micro
                lis = Listener(_on_double_in_jarvis, muted=_speaking)
                lis.start()
                _log("j'écoute les claps")
            elif not on and lis is not None:
                lis.stop(); lis = None
                _log("claps désactivés")
            if lis is not None:
                lis.det.set_sens(_sens())
        except Exception as e:
            _log(f"micro indisponible ({type(e).__name__}: {e}), nouvel essai dans 20 s")
            if lis is not None:
                lis.stop()
            lis = None
            time.sleep(18)
        time.sleep(2)


# ── guetteur (Jarvis fermé) : python clap_wake.py --launcher ───────────────
def _jarvis_alive() -> bool:
    try:
        return time.time() - os.path.getmtime(ALIVE) < 8
    except OSError:
        return False


def _launch_jarvis():
    main = os.path.join(ROOT, "main.py")
    py = os.path.join(os.path.dirname(sys.executable), "python.exe")
    if not os.path.exists(py):
        py = sys.executable
    env = dict(os.environ, JARVIS_CLAP_WAKE_ON_START="1")
    kw = {}
    if os.name == "nt":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 7                        # fenêtre de commande réduite
        kw = {"creationflags": subprocess.CREATE_NEW_CONSOLE, "startupinfo": si}
    subprocess.Popen([py, main], cwd=ROOT, env=env, **kw)


def launcher():
    lock = socket.socket()
    try:
        lock.bind(("127.0.0.1", LAUNCHER_PORT))
    except OSError:
        return                                    # un guetteur tourne déjà
    if not _DEPS or not os.path.exists(os.path.join(ROOT, "main.py")):
        _log("guetteur : il manque numpy/sounddevice ou main.py")
        return
    _log("guetteur prêt")
    launched_at = 0.0
    fired = threading.Event()
    lis = None
    while True:
        cfg = _cfg()
        if cfg.get("enabled", True) is False or cfg.get("launch_when_closed", True) is False:
            _log("guetteur désactivé dans les réglages")
            if lis:
                lis.stop()
            return
        busy = _jarvis_alive() or time.time() - launched_at < 90
        try:
            if busy and lis is not None:
                lis.stop(); lis = None
            elif not busy and lis is None:
                lis = Listener(fired.set)
                lis.start()
        except Exception as e:
            _log(f"guetteur : micro indisponible ({type(e).__name__})")
            lis = None
            time.sleep(20)
        if fired.wait(2):
            fired.clear()
            if not _jarvis_alive() and time.time() - launched_at > 90:
                _log("double clap → je lance Jarvis")
                launched_at = time.time()
                if lis:
                    lis.stop(); lis = None
                try:
                    _launch_jarvis()
                except Exception as e:
                    _log(f"lancement impossible : {e}")


# ── mise à jour automatique (même système que les autres plugins) ──────────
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
    compile(src, me, "exec")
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
    time.sleep(20)
    while True:
        if _cfg().get("auto_update", True) is not False and not os.environ.get("JARVIS_NO_AUTOUPDATE"):
            try:
                UPDATE_STATUS = _update_once()
            except Exception as e:
                UPDATE_STATUS = f"vérification impossible ({type(e).__name__})"
            _log(f"mise à jour : {UPDATE_STATUS}")
            if UPDATE_STATUS.startswith("mis à jour"):
                return
        time.sleep(12 * 3600)


# ── test depuis les réglages ───────────────────────────────────────────────
def _test(values: dict):
    if not _DEPS:
        return False, "Il manque numpy ou sounddevice (pip install -r requirements.txt)."
    try:
        sens = int(str(values.get("sensitivity") or "5").strip())
    except Exception:
        sens = 5
    hit = threading.Event()
    lis = Listener(hit.set)
    lis.det.set_sens(sens)
    try:
        lis.start()
    except Exception as e:
        return False, f"Micro indisponible : {e}"
    ok = hit.wait(8)
    lis.stop()
    loud = lis.det.peak_max
    if ok:
        return True, f"👏👏 Double clap entendu ! (niveau {loud:.2f})"
    if loud < lis.det.pmin:
        return False, f"Rien entendu d'assez fort (niveau {loud:.2f}). Tape plus fort ou monte la sensibilité."
    return False, f"Son entendu (niveau {loud:.2f}) mais pas 2 claps nets. Réessaie : 2 claps secs, ni trop vite ni trop lent."


if __name__ != "__main__" and _DEPS and not os.environ.get("JARVIS_CLAP_NO_THREAD"):
    threading.Thread(target=_plugin_loop, name="clap-wake", daemon=True).start()
    threading.Thread(target=_auto_update_loop, name=PLUGIN_ID + "-update", daemon=True).start()

PLUGIN = {
    "name": "clap_wake",
    "description": (
        "Active, désactive ou donne l'état du réveil par double clap (taper deux fois dans les mains "
        "pour réveiller ou lancer Jarvis). À utiliser quand l'utilisateur dit « active / désactive les claps », "
        "« le réveil par claps marche ? »."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {"action": {"type": "STRING", "description": "on, off ou status"}},
        "required": [],
    },
}

PLUGIN_SETTINGS = {
    "namespace": NS,
    "title": "Réveil par claps 👏👏",
    "fields": [
        {"key": "enabled", "label": "Réveiller Jarvis en tapant 2 fois dans les mains", "type": "toggle", "default": True},
        {"key": "launch_when_closed", "label": "Lancer Jarvis par 2 claps même s'il est fermé (démarre avec Windows)", "type": "toggle", "default": True},
        {"key": "sensitivity", "label": "Sensibilité de 1 à 10 (5 = normal, plus haut = claps plus doux)", "type": "text", "placeholder": "5"},
        {"key": "auto_update", "label": "Mises à jour automatiques du plugin", "type": "toggle", "default": True},
    ],
    "action": {"label": "TESTER (tape 2 fois)", "run": _test},
}


def run(parameters: dict, player=None, session_memory=None) -> str:
    action = str((parameters or {}).get("action") or "status").lower().strip()
    try:
        if action in ("on", "off"):
            from memory.config_manager import get_plugin_config, save_plugin_config
            cfg = dict(get_plugin_config(NS) or {})
            cfg["enabled"] = action == "on"
            save_plugin_config(NS, cfg)
            return "Réveil par claps activé, Monsieur." if action == "on" else "Réveil par claps désactivé, Monsieur."
        on = _cfg().get("enabled", True) is not False
        return ("Le réveil par claps est actif : tapez deux fois dans vos mains." if on
                else "Le réveil par claps est désactivé.")
    except Exception as e:
        return f"Réveil par claps : erreur ({e})."


if __name__ == "__main__" and "--launcher" in sys.argv:
    launcher()
