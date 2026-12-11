#!/usr/bin/env python3
"""
Smart Vision — local web server.

Serves the website, keeps the Gemini API key on this computer (never sent to
the browser), and stores known faces as plain photos in known_faces/<Name>/.

Run:  python3 server.py      then open http://localhost:8000
Uses only the Python standard library — nothing to install.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import threading
import sys
import time
import urllib.error
import urllib.request
import wave
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
FACES = ROOT / "known_faces"
PORT = int(os.environ.get("PORT", "8000"))

# Online hosting (Render sets RENDER=true): listen on all interfaces and require a password.
# On your own computer nothing changes: local only, no password.
ONLINE = bool(os.environ.get("RENDER") or os.environ.get("SMART_VISION_ONLINE"))
HOST = os.environ.get("HOST", "0.0.0.0" if ONLINE else "127.0.0.1")
SITE_PASSWORD = os.environ.get("SITE_PASSWORD", "")
PEOPLE_PIN = os.environ.get("PEOPLE_PIN", "")      # optional: fixed People PIN (online disks are wiped on restart)
SESSION_DAYS = 30
LOGIN_FAILS = {"count": 0, "until": 0.0}


def session_token() -> str:
    """Same value for the same password, so logins survive server restarts; a new password logs everyone out."""
    return hmac.new(SITE_PASSWORD.encode(), b"smart-vision-session", hashlib.sha256).hexdigest()

# Tried in order; if one is unavailable or over quota, the next is used.
# flash-lite answers in ~2 s; gemini-3.5-flash "thinks" first and can take 10-25 s, so it is last.
MODELS = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"]
FAST_THINKING = {"gemini-3.5-flash": {"thinkingLevel": "minimal"}}

# Models that recently said "quota exceeded" or "overloaded" are skipped until this time.
COOLDOWN: dict[str, float] = {}


def cool_down(model: str, code: int, detail: str) -> None:
    if code == 429:
        m = re.search(r'"retryDelay":\s*"(\d+)', detail)
        seconds = max(30, int(m.group(1))) if m else (3600 if "PerDay" in detail else 60)
    elif code in (500, 503, 504):
        seconds = 20
    else:
        return
    COOLDOWN[model] = time.time() + seconds
    print(f"  {model} paused for {seconds}s (HTTP {code})", file=sys.stderr)


def usable(models: list[str]) -> list[str]:
    """Models not cooling down, in order; if all are, the one that recovers soonest."""
    now = time.time()
    ready = [m for m in models if COOLDOWN.get(m, 0) <= now]
    return ready or [min(models, key=lambda m: COOLDOWN.get(m, 0))]
IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp"}

# Natural voices (Gemini text-to-speech). Cached on disk so repeated phrases play instantly.
TTS_MODELS = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts", "gemini-3.1-flash-tts-preview"]
VOICES = {"Sulafat", "Kore", "Puck", "Charon", "Aoede", "Leda", "Achird", "Zephyr"}
TTS_CACHE = ROOT / ".cache" / "tts"


def load_api_key() -> str:
    env_file = ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if line.startswith("GEMINI_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return os.environ.get("GEMINI_API_KEY", "")


API_KEY = load_api_key()

PROMPTS = {
    "describe": (
        "You are the eyes of a blind or low-vision person. Describe this camera view so it "
        "can be read aloud. Use 2 to 4 short, plain sentences. Start with the most important "
        "thing. Say where things are (left, right, ahead, near, far). Always mention hazards "
        "such as steps, obstacles, traffic or wet floors first. Mention people and what they "
        "are doing, and briefly mention any visible signs. Do not use markdown, lists or emoji. "
        "If the image is too dark or blurry, say so and suggest how to hold the camera."
    ),
    "read": (
        "Read out all the text in this image for a blind person, exactly as written, in natural "
        "reading order (top to bottom, left to right). For documents, read the full text. For "
        "products or signs, read the main text first. Do not add commentary, markdown or "
        "descriptions of layout. If text is cut off at the edge, say 'text continues off the edge' "
        "at that point. If there is no readable text, reply only: I can't find any readable text. "
        "Try moving the camera closer."
    ),
    "ask": (
        "You are the eyes of a blind or low-vision person. Answer their question about this "
        "camera view in 1 to 3 short, plain sentences that will be read aloud. Be direct and "
        "honest; if you cannot tell from the image, say so. No markdown, lists or emoji.\n\n"
        "Question: "
    ),
}


def gemini_request(body: dict, timeout: float = 30) -> str:
    """Send a generateContent request, trying each usable model in turn. Returns the answer text."""
    if not API_KEY:
        raise RuntimeError("No Gemini API key. Put GEMINI_API_KEY=... in the .env file.")
    last_error = "unknown error"
    for model in usable(MODELS):
        payload = json.loads(json.dumps(body))
        if model in FAST_THINKING:
            payload.setdefault("generationConfig", {})["thinkingConfig"] = FAST_THINKING[model]
        req = urllib.request.Request(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json", "x-goog-api-key": API_KEY},
        )
        started = time.time()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.load(resp)
            parts = data["candidates"][0]["content"]["parts"]
            text = " ".join(p.get("text", "") for p in parts if not p.get("thought")).strip()
            if text:
                print(f"  {model}: {time.time() - started:.1f}s", file=sys.stderr)
                return text
            last_error = "empty answer"
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:4000]
            last_error = f"{model}: HTTP {e.code} {detail[:200]}"
            cool_down(model, e.code, detail)
            if e.code in (400, 401, 403):  # bad key or bad request: other models won't help
                break
        except Exception as e:  # network problems, timeouts, unexpected replies
            last_error = f"{model}: {e}"
            COOLDOWN[model] = time.time() + 20
        print("Gemini:", last_error, file=sys.stderr)
    raise RuntimeError(last_error)


def people_note(people) -> str:
    """Tell Gemini exactly which face belongs to whom, using face boxes (0-1000, like box_2d)."""
    if isinstance(people, str):  # older format: "Adarsha (on the left)"
        return f"\n\nFace recognition has identified these people in view: {people}. Use their names." if people else ""
    lines, named = [], False
    for p in people or []:
        box = p.get("box")
        if not (isinstance(box, list) and len(box) == 4):
            continue
        where = f"face at box_2d {[int(max(0, min(1000, v))) for v in box]}"
        name = re.sub(r"[^\w \-']", "", str(p.get("name") or ""))[:40]
        if name and p.get("sure"):
            lines.append(f"- {name}: {where}"); named = True
        elif name:
            lines.append(f"- uncertain match, might be {name} (call them 'someone who looks like {name}', never just '{name}'): {where}"); named = True
        else:
            lines.append(f"- someone not recognised: {where}")
    if not named:
        return ""
    return (
        "\n\nFace recognition running on the user's device has identified the people in this image "
        "(box_2d is [ymin, xmin, ymax, xmax] on a 0-1000 scale):\n" + "\n".join(lines) +
        "\nUse these names naturally, for example 'Adarsha is sitting on the left, typing on a laptop', "
        "instead of 'a man' or 'a person'. Mention named people early and say what each one is doing. "
        "Only give a name to the face it belongs to. For an uncertain match, say 'someone who looks like <name>'. "
        "When referring back to a named person, use their name or 'they', not he or she. "
        "Call anyone not recognised 'someone' or 'a person'. Never guess other names."
    )


def history_note(history) -> str:
    """Recent questions and answers, so follow-ups like "what's the expiry date?" make sense."""
    lines = []
    for h in (history or [])[-3:]:
        if isinstance(h, dict) and h.get("q") and h.get("a"):
            lines.append(f"User: {str(h['q'])[:300]}\nYou answered: {str(h['a'])[:1200]}")
    if not lines:
        return ""
    return (
        "\n\nEarlier in this conversation (the new photo usually shows the same thing; use this only "
        "if the question refers back to it):\n" + "\n\n".join(lines)
    )


def build_prompt(task: str, question: str = "", people=None, history=None) -> str:
    prompt = PROMPTS[task] + (question if task == "ask" else "")
    if people and task != "read":
        prompt += people_note(people)
    if task == "ask":
        prompt += history_note(history)
    return prompt


def stream_gemini(task: str, image_b64: str, question: str, people, send, history=None) -> None:
    """Stream the answer text: send(piece) is called as Gemini writes. Falls back to the next
    model only if nothing has been sent yet."""
    if not API_KEY:
        raise RuntimeError("No Gemini API key. Put GEMINI_API_KEY=... in the .env file.")
    body = {
        "contents": [{"parts": [
            {"inline_data": {"mime_type": "image/jpeg", "data": image_b64}},
            {"text": build_prompt(task, question, people, history)},
        ]}],
        "generationConfig": {"temperature": 0.2},
    }
    last_error = "unknown error"
    for model in usable(MODELS):
        payload = json.loads(json.dumps(body))
        if model in FAST_THINKING:
            payload["generationConfig"]["thinkingConfig"] = FAST_THINKING[model]
        req = urllib.request.Request(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json", "x-goog-api-key": API_KEY},
        )
        started, sent_any, finish = time.time(), False, None
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                for line in resp:
                    if not line.startswith(b"data:"):
                        continue
                    chunk = json.loads(line[5:])
                    finish = chunk.get("candidates", [{}])[0].get("finishReason") or finish
                    for part in chunk.get("candidates", [{}])[0].get("content", {}).get("parts", []):
                        if part.get("text") and not part.get("thought"):
                            if not sent_any:
                                print(f"  {model}: first words after {time.time() - started:.1f}s", file=sys.stderr)
                            send(part["text"])
                            sent_any = True
            if sent_any:
                if finish != "STOP":
                    print(f"  {model}: answer ended early (finishReason={finish})", file=sys.stderr)
                return
            last_error = "empty answer"
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:4000]
            last_error = f"{model}: HTTP {e.code} {detail[:200]}"
            cool_down(model, e.code, detail)
            if e.code in (400, 401, 403):
                break
        except (BrokenPipeError, ConnectionResetError):
            return  # the browser stopped listening (user pressed Stop)
        except Exception as e:
            if sent_any:
                raise RuntimeError(f"{model}: {e}")
            last_error = f"{model}: {e}"
            COOLDOWN[model] = time.time() + 20
        print("Gemini:", last_error, file=sys.stderr)
    raise RuntimeError(last_error)


def ask_gemini(task: str, image_b64: str, question: str = "", people=None, history=None) -> str:
    prompt = build_prompt(task, question, people, history)
    return gemini_request({
        "contents": [{"parts": [
            {"inline_data": {"mime_type": "image/jpeg", "data": image_b64}},
            {"text": prompt},
        ]}],
        "generationConfig": {"temperature": 0.2},
    })


LOCATE_PROMPT = (
    'A blind person is looking for "{target}". Find it in this camera image. If several things '
    "match, pick the one closest to the camera. Reply with JSON only, in this form: "
    '{{"found": true, "box_2d": [ymin, xmin, ymax, xmax], "label": "short name", '
    '"where": "very short spoken description of where it is, relative to nearby things, e.g. on the desk next to the laptop"}}. '
    "box_2d uses integers from 0 to 1000. If it is not clearly visible, reply "
    '{{"found": false, "box_2d": null, "label": "", "where": ""}}. Do not guess.'
)


# Re-checks while tracking only need the box: a shorter answer comes back faster.
VERIFY_PROMPT = (
    'Find "{target}" in this camera image (the one closest to the camera if several). Reply with JSON only: '
    '{{"found": true, "box_2d": [ymin, xmin, ymax, xmax]}} with integers 0 to 1000, or {{"found": false}} '
    "if it is not clearly visible."
)


def locate(image_b64: str, target: str, brief: bool = False, alts=None) -> dict:
    """Ask Gemini where an object is. Returns found, box [x, y, w, h] in 0..1, label, where."""
    target = re.sub(r"[\"\n]", " ", target).strip()[:80]
    if not target:
        raise ValueError("What should I look for?")
    prompt = (VERIFY_PROMPT if brief else LOCATE_PROMPT).format(target=target)
    alts = [re.sub(r"[\"\n]", " ", str(a)).strip()[:40] for a in (alts or []) if str(a).strip()][:4]
    if alts and not brief:
        # Speech recognition may have misheard the object; let the image decide.
        # Sent only after "{target}" alone wasn't found: the request was spoken and may be misheard.
        prompt += (f' The request was spoken, so "{target}" may have been misheard. If there is no {target}, '
                   "look for one of these instead, in this order: " + ", ".join(f'"{a}"' for a in alts)
                   + ". Put the name of what you found in label.")
    text = gemini_request({
        "contents": [{"parts": [
            {"inline_data": {"mime_type": "image/jpeg", "data": image_b64}},
            {"text": prompt},
        ]}],
        "generationConfig": {"temperature": 0, "responseMimeType": "application/json",
                             "maxOutputTokens": 60 if brief else 200},
    }, timeout=9)   # a busy model shouldn't stall the search: move on to the next one
    m = re.search(r"\{.*\}", text, re.S)
    data = json.loads(m.group(0) if m else text)
    if isinstance(data, list):
        data = data[0] if data else {"found": False}
    box = data.get("box_2d")
    if not data.get("found") or not box or len(box) != 4:
        return {"found": False}
    ymin, xmin, ymax, xmax = [max(0.0, min(1000.0, float(v))) / 1000 for v in box]
    if xmax - xmin < 0.005 or ymax - ymin < 0.005:
        return {"found": False}
    return {
        "found": True,
        "box": [xmin, ymin, xmax - xmin, ymax - ymin],
        "label": str(data.get("label") or target)[:60],
        "where": str(data.get("where") or "")[:160],
    }


class QuotaError(RuntimeError):
    pass


def to_wav(raw: bytes, mime: str) -> bytes:
    """Gemini returns WAV or raw 16-bit PCM ("audio/l16; rate=24000"); always hand back WAV."""
    if raw[:4] == b"RIFF":
        return raw
    m = re.search(r"rate=(\d+)", mime)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(m.group(1)) if m else 24000)
        w.writeframes(raw)
    return buf.getvalue()


def gemini_speech(text: str, voice: str) -> bytes:
    if not API_KEY:
        raise RuntimeError("No Gemini API key.")
    text = text.strip()[:1500]
    voice = voice if voice in VOICES else "Sulafat"
    key = hashlib.sha1(f"{voice}|{text}".encode()).hexdigest()
    cached = TTS_CACHE / f"{key}.wav"
    if cached.exists():
        return cached.read_bytes()
    body = json.dumps({
        "contents": [{"parts": [{"text": text}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}},
        },
    }).encode()
    ready = [m for m in TTS_MODELS if COOLDOWN.get(m, 0) <= time.time()]
    if not ready:
        raise QuotaError("Natural voice limit reached for now.")
    last_error = "unknown error"
    for model in ready:
        req = urllib.request.Request(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            data=body,
            headers={"Content-Type": "application/json", "x-goog-api-key": API_KEY},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.load(resp)
            part = data["candidates"][0]["content"]["parts"][0]["inlineData"]
            wav = to_wav(base64.b64decode(part["data"]), part.get("mimeType", ""))
            if len(text) <= 400:
                TTS_CACHE.mkdir(parents=True, exist_ok=True)
                cached.write_bytes(wav)
            return wav
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:4000]
            last_error = f"{model}: HTTP {e.code} {detail[:200]}"
            cool_down(model, e.code, detail)
            if e.code in (401, 403):
                break
        except Exception as e:
            last_error = f"{model}: {e}"
            COOLDOWN[model] = time.time() + 20
        print("TTS:", last_error, file=sys.stderr)
    if all(COOLDOWN.get(m, 0) > time.time() for m in TTS_MODELS):
        raise QuotaError("Natural voice limit reached for now.")
    raise RuntimeError(last_error)


def safe_name(name: str) -> str:
    name = re.sub(r"[^\w \-]", "", name, flags=re.UNICODE).strip()
    name = re.sub(r"\s+", " ", name)[:40]
    if not name or name.startswith("."):
        raise ValueError("Please give a valid name.")
    return name.title()


def list_faces() -> list[dict]:
    people = []
    if not FACES.exists():
        return people
    for d in sorted(FACES.iterdir(), key=lambda p: p.name.lower()):
        if not d.is_dir() or d.name.startswith("."):
            continue
        photos = [
            {"file": f.name, "url": f"/faces/{d.name}/{f.name}", "mtime": int(f.stat().st_mtime)}
            for f in sorted(d.iterdir())
            if f.suffix.lower() in IMAGE_EXT
        ]
        people.append({"name": d.name, "photos": photos})
    return people


# ======================= People PIN lock =======================
# The People section (photos and names) is behind a PIN. Only a salted hash is stored, in
# .people_pin; delete that file to reset a forgotten PIN. Unlocking gives a short-lived token.
PIN_FILE = ROOT / ".people_pin"
TOKEN_MINUTES = 10
TOKENS: dict[str, float] = {}
FAILS = {"count": 0, "until": 0.0}
PIN_LOCK = threading.Lock()


def _hash_pin(pin: str, salt: bytes) -> str:
    return hashlib.pbkdf2_hmac("sha256", pin.encode(), salt, 200_000).hex()


def set_pin(pin: str) -> None:
    if PEOPLE_PIN:
        raise ValueError("The PIN is set in the hosting settings (PEOPLE_PIN), so change it there.")
    if not re.fullmatch(r"\d{4,8}", pin):
        raise ValueError("The PIN must be 4 to 8 digits.")
    salt = secrets.token_bytes(16)
    PIN_FILE.write_text(f"{salt.hex()}:{_hash_pin(pin, salt)}")
    os.chmod(PIN_FILE, 0o600)


def unlock_people(pin: str) -> tuple[bool, str]:
    with PIN_LOCK:
        now = time.time()
        if now < FAILS["until"]:
            return False, f"Too many wrong tries. Wait {int(FAILS['until'] - now) + 1} seconds."
        if PEOPLE_PIN:                                     # set by the host (online)
            if not secrets.compare_digest(pin, PEOPLE_PIN):
                FAILS["count"] += 1
                if FAILS["count"] >= 5:
                    FAILS.update(count=0, until=now + 60)
                    return False, "Too many wrong tries. Wait 60 seconds."
                return False, "Wrong PIN."
        elif not PIN_FILE.exists():
            set_pin(pin)                                   # first use: this becomes the PIN
        else:
            salt_hex, good = PIN_FILE.read_text().strip().split(":")
            if not secrets.compare_digest(_hash_pin(pin, bytes.fromhex(salt_hex)), good):
                FAILS["count"] += 1
                if FAILS["count"] >= 5:
                    FAILS.update(count=0, until=now + 60)
                    return False, "Too many wrong tries. Wait 60 seconds."
                return False, "Wrong PIN."
        FAILS["count"] = 0
        token = secrets.token_urlsafe(24)
        TOKENS[token] = now + TOKEN_MINUTES * 60
        return True, token


def check_token(token: str) -> bool:
    exp = TOKENS.get(token)
    if not exp or exp < time.time():
        TOKENS.pop(token, None)
        return False
    TOKENS[token] = time.time() + TOKEN_MINUTES * 60     # stays open while in use
    return True


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def log_message(self, fmt, *args):  # quieter console: only API calls and errors
        if "/api/" in self.path or (args and str(args[1]).startswith(("4", "5"))):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if length > 25_000_000:
            raise ValueError("Upload too large.")
        return json.loads(self.rfile.read(length) or b"{}")

    # ---------- site password (only when SITE_PASSWORD is set) ----------
    PUBLIC = {"/login", "/api/login", "/favicon.ico"}

    def logged_in(self) -> bool:
        if not SITE_PASSWORD:
            return not ONLINE              # online without a password: closed, never open to everyone
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "sv_session" and hmac.compare_digest(v, session_token()):
                return True
        return False

    def require_login(self, path: str) -> bool:
        """True if the request may go on; otherwise sends a redirect (pages) or 401 (API) and returns False."""
        if path in self.PUBLIC or self.logged_in():
            return True
        if path.startswith(("/api/", "/faces/")):
            self.send_json({"error": "Please log in again.", "login": True}, 401)
        else:
            self.send_response(302)
            self.send_header("Location", "/login")
            self.send_header("Content-Length", "0")
            self.end_headers()
        return False

    def login(self, body: dict) -> None:
        now = time.time()
        if now < LOGIN_FAILS["until"]:
            return self.send_json({"error": f"Too many wrong tries. Wait {int(LOGIN_FAILS['until'] - now) + 1} seconds."}, 429)
        if not SITE_PASSWORD:
            return self.send_json({"error": "The site password isn't set up yet. Add SITE_PASSWORD in the hosting settings."}, 503)
        if not hmac.compare_digest(str(body.get("password", "")), SITE_PASSWORD):
            LOGIN_FAILS["count"] += 1
            if LOGIN_FAILS["count"] >= 8:
                LOGIN_FAILS.update(count=0, until=now + 120)
            time.sleep(0.8)                                  # slows down guessing
            return self.send_json({"error": "Wrong password."}, 403)
        LOGIN_FAILS["count"] = 0
        secure = "; Secure" if self.headers.get("X-Forwarded-Proto", "") == "https" else ""
        data = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Set-Cookie", f"sv_session={session_token()}; Path=/; Max-Age={SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax{secure}")
        self.end_headers()
        self.wfile.write(data)

    def people_unlocked(self) -> bool:
        return check_token(self.headers.get("X-People-Token", ""))

    # ---------- GET ----------
    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        if not self.require_login(path):
            return
        if path == "/login":
            if (not SITE_PASSWORD and not ONLINE) or (SITE_PASSWORD and self.logged_in()):
                self.send_response(302)
                self.send_header("Location", "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            data = (STATIC / "login.html").read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/login.html":
            return self.send_json({"error": "Not found"}, 404)
        if path == "/api/faces":
            return self.send_json(list_faces())
        if path == "/api/people/lock":
            return self.send_json({"set": bool(PEOPLE_PIN) or PIN_FILE.exists()})
        if path == "/api/status":
            return self.send_json({"gemini": bool(API_KEY), "models": MODELS, "voices": sorted(VOICES), "online": ONLINE})
        if path.startswith("/faces/"):
            parts = path.split("/")[2:]
            if len(parts) == 2:
                f = (FACES / parts[0] / parts[1]).resolve()
                if f.is_file() and FACES.resolve() in f.parents and f.suffix.lower() in IMAGE_EXT:
                    data = f.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", self.guess_type(str(f)))
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
            return self.send_json({"error": "Not found"}, 404)
        return super().do_GET()

    # ---------- POST ----------
    def do_POST(self):
        path = urlparse(self.path).path
        if not self.require_login(path):
            return
        try:
            body = self.read_json()
            if path == "/api/login":
                return self.login(body)
            if path in ("/api/describe/stream", "/api/read/stream", "/api/ask/stream"):
                task = path.split("/")[2]
                image = body.get("image", "").split(",", 1)[-1]
                if not image:
                    raise ValueError("No image received.")
                started = {"headers": False}

                def send(piece: str) -> None:
                    if not started["headers"]:
                        self.send_response(200)
                        self.send_header("Content-Type", "application/x-ndjson")
                        self.end_headers()
                        started["headers"] = True
                    self.wfile.write((json.dumps({"t": piece}) + "\n").encode())
                    self.wfile.flush()

                try:
                    stream_gemini(task, image, body.get("question", ""), body.get("people", ""), send, body.get("history"))
                except RuntimeError as e:
                    if not started["headers"]:
                        raise
                    self.wfile.write((json.dumps({"error": str(e)}) + "\n").encode())
                return

            if path in ("/api/describe", "/api/read", "/api/ask"):
                task = path.rsplit("/", 1)[1]
                image = body.get("image", "").split(",", 1)[-1]
                if not image:
                    raise ValueError("No image received.")
                started = time.time()
                text = ask_gemini(task, image, body.get("question", ""), body.get("people", ""), body.get("history"))
                return self.send_json({"text": text, "seconds": round(time.time() - started, 1)})

            if path == "/api/locate":
                image = body.get("image", "").split(",", 1)[-1]
                if not image:
                    raise ValueError("No image received.")
                started = time.time()
                result = locate(image, body.get("target", ""), bool(body.get("brief")), body.get("alts"))
                result["seconds"] = round(time.time() - started, 1)
                return self.send_json(result)

            if path == "/api/speak":
                text = body.get("text", "").strip()
                if not text:
                    raise ValueError("No text.")
                wav = gemini_speech(text, body.get("voice", ""))
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav)))
                self.end_headers()
                self.wfile.write(wav)
                return

            if path == "/api/people/unlock":
                ok, info = unlock_people(str(body.get("pin", "")))
                if not ok:
                    return self.send_json({"error": info}, 403)
                return self.send_json({"token": info, "minutes": TOKEN_MINUTES})

            if path == "/api/people/pin":       # change the PIN (needs the People section unlocked)
                if not self.people_unlocked():
                    return self.send_json({"error": "Locked."}, 403)
                set_pin(str(body.get("pin", "")))
                return self.send_json({"ok": True})

            if path == "/api/people/lock":
                TOKENS.pop(self.headers.get("X-People-Token", ""), None)
                return self.send_json({"ok": True})

            if path == "/api/faces":
                name = safe_name(body.get("name", ""))
                header, _, b64 = body.get("image", "").partition(",")
                ext = ".png" if "png" in header else ".jpg"
                raw = base64.b64decode(b64)
                folder = FACES / name
                folder.mkdir(parents=True, exist_ok=True)
                f = folder / f"{int(time.time() * 1000)}{ext}"
                f.write_bytes(raw)
                return self.send_json({"ok": True, "name": name, "file": f.name})
        except (ValueError, KeyError, json.JSONDecodeError) as e:
            return self.send_json({"error": str(e)}, 400)
        except QuotaError as e:
            return self.send_json({"error": str(e), "quota": True}, 429)
        except RuntimeError as e:
            return self.send_json({"error": str(e)}, 502)
        return self.send_json({"error": "Not found"}, 404)

    # ---------- DELETE ----------
    def do_DELETE(self):
        if not self.require_login(urlparse(self.path).path):
            return
        parts = unquote(urlparse(self.path).path).split("/")[3:]  # /api/faces/<name>[/<file>]
        if not self.people_unlocked():
            return self.send_json({"error": "The People section is locked."}, 403)
        try:
            name = safe_name(parts[0]) if parts else ""
            target = (FACES / name / parts[1]) if len(parts) > 1 else (FACES / name)
            target = target.resolve()
            if not name or FACES.resolve() not in target.parents or not target.exists():
                raise ValueError("Not found.")
            shutil.rmtree(target) if target.is_dir() else target.unlink()
            folder = FACES / name
            if folder.exists() and not any(folder.iterdir()):
                folder.rmdir()
            return self.send_json({"ok": True})
        except (ValueError, IndexError) as e:
            return self.send_json({"error": str(e)}, 404)


if __name__ == "__main__":
    FACES.mkdir(exist_ok=True)
    print(f"Smart Vision running at  http://localhost:{PORT}" + ("  (online mode)" if ONLINE else ""))
    print("Gemini key:", "found" if API_KEY else "MISSING — add it to .env (or GEMINI_API_KEY in the host settings)")
    if ONLINE and not SITE_PASSWORD:
        print("WARNING: SITE_PASSWORD is not set, so the site stays locked. Add it in the hosting settings.")
    print("Press Ctrl+C to stop.")
    try:
        ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
