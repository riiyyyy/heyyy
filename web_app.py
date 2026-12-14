import datetime
import hmac
import json
import logging
import os
import re
import uuid
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from dotenv import load_dotenv

from parsers.whatsapp_parser import WhatsAppParser
from repository.chat_repository import ChatRepository
from services.auth_service import AuthService, LETTER_SESSION_USER, SESSION_COOKIE_NAME
from services.nvidia_client import NvidiaClient

load_dotenv(override=True)

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = (BASE_DIR / "static").resolve()
PRIVATE_UPLOAD_DIR = (BASE_DIR / "data" / "uploads").resolve()
LEGACY_STATIC_UPLOAD_DIR = (STATIC_DIR / "uploads").resolve()

HOST = os.getenv("HOST", "127.0.0.1")
PORT = int(os.getenv("PORT", "8000"))
TRUST_PROXY = os.getenv("TRUST_PROXY", "false").lower() == "true"
COOKIE_SECURE_ENV = os.getenv("COOKIE_SECURE", "").lower()

MAX_JSON_BYTES = 1 * 1024 * 1024  # 1 MB
MAX_IMPORT_BYTES = int(os.getenv("MAX_IMPORT_MB", "25")) * 1024 * 1024
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_MB", "100")) * 1024 * 1024

ALLOWED_STATIC_EXTENSIONS = {
    ".html", ".css", ".js", ".mp3", ".ogg", ".wav", ".m4a",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico",
}
ALLOWED_MEDIA_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".mp4", ".mov",
}
MEDIA_FILENAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.(jpg|jpeg|png|gif|webp|heic|mp4|mov)$", re.IGNORECASE)

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".mov": "video/quicktime",
    ".mp4": "video/mp4",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
}

CSP_LOGIN = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-inline'; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob:; "
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
)

CSP_APP = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob:; "
    "connect-src 'self'; "
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
)


def is_valid_media_bytes(ext: str, data: bytes) -> bool:
    """Validate basic file signatures to block disguised HTML/script uploads."""
    if not data or len(data) < 8:
        return False
    ext = ext.lower()
    if ext in (".jpg", ".jpeg"):
        return data.startswith(b"\xff\xd8\xff")
    if ext == ".png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if ext == ".gif":
        return data.startswith((b"GIF87a", b"GIF89a"))
    if ext == ".webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    if ext in (".heic", ".mp4", ".mov"):
        # ISO Base Media / QuickTime box headers (ftyp, moov, mdat, wide, free)
        return len(data) >= 12 and data[4:8] in (b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip")
    return False


def parse_multipart(body_bytes, content_type):
    match = re.search(r"boundary=([^;]+)", content_type)
    if not match:
        return None, None
    boundary = match.group(1).strip().strip('"')
    boundary_bytes = b"--" + boundary.encode("utf-8")

    parts = body_bytes.split(boundary_bytes)
    for part in parts:
        if not part or part in (b"\r\n", b"--\r\n", b"--"):
            continue
        if b"\r\n\r\n" not in part:
            continue
        part_headers_bytes, part_body = part.split(b"\r\n\r\n", 1)
        part_headers = part_headers_bytes.decode("utf-8", errors="ignore")

        if 'name="chat_file"' in part_headers:
            fn_match = re.search(r'filename="([^"]+)"', part_headers)
            raw_name = fn_match.group(1) if fn_match else "chat.txt"
            filename = os.path.basename(raw_name) or "chat.txt"

            if part_body.endswith(b"\r\n"):
                part_body = part_body[:-2]
            elif part_body.endswith(b"\r\n--"):
                part_body = part_body[:-4]
            elif part_body.endswith(b"--"):
                part_body = part_body[:-2]

            return filename, part_body.decode("utf-8", errors="ignore")

    return None, None


def parse_multipart_form(body_bytes, content_type):
    match = re.search(r"boundary=([^;]+)", content_type)
    if not match:
        return {}, {}
    boundary = match.group(1).strip().strip('"')
    boundary_bytes = b"--" + boundary.encode("utf-8")

    parts = body_bytes.split(boundary_bytes)
    fields = {}
    files = {}

    for part in parts:
        if not part or part == b"\r\n" or part.startswith(b"--"):
            continue
        if b"\r\n\r\n" not in part:
            continue
        part_headers_bytes, part_body = part.split(b"\r\n\r\n", 1)
        part_headers = part_headers_bytes.decode("utf-8", errors="ignore")

        if part_body.startswith(b"\r\n"):
            part_body = part_body[2:]
        if part_body.endswith(b"\r\n"):
            part_body = part_body[:-2]

        name_match = re.search(r'name="([^"]+)"', part_headers)
        if not name_match:
            continue
        field_name = name_match.group(1)

        fn_match = re.search(r'filename="([^"]+)"', part_headers)
        if fn_match:
            filename = os.path.basename(fn_match.group(1))
            if filename:
                files[field_name] = {
                    "filename": filename,
                    "content": part_body,
                }
        else:
            fields[field_name] = part_body.decode("utf-8", errors="ignore")

    return fields, files


def extract_month_and_hour(ts):
    if not ts:
        return None, None
    iso_match = re.match(r"^\d{4}-(\d{2})-\d{2}T(\d{2})", ts)
    if iso_match:
        return iso_match.group(1), iso_match.group(2)

    parts = ts.split()
    if len(parts) < 2:
        return None, None
    date_part, time_part = parts[0], parts[1]

    date_sep = "/" if "/" in date_part else "-"
    date_subparts = date_part.split(date_sep)
    if len(date_subparts) < 3:
        return None, None

    val1 = int(date_subparts[0]) if date_subparts[0].isdigit() else 0
    val2 = int(date_subparts[1]) if date_subparts[1].isdigit() else 0

    if len(date_subparts[0]) == 4:
        month = date_subparts[1]
    elif val1 > 12:
        month = date_subparts[1]
    elif val2 > 12:
        month = date_subparts[0]
    else:
        month = date_subparts[0]

    if month and month.isdigit():
        month = month.zfill(2)
    else:
        month = None

    time_subparts = time_part.split(":")
    if not time_subparts:
        return month, None
    hour = time_subparts[0]

    if hour.isdigit():
        h_val = int(hour)
        if "pm" in ts.lower():
            if h_val < 12:
                h_val += 12
        elif "am" in ts.lower():
            if h_val == 12:
                h_val = 0
        hour = f"{h_val:02d}"
    else:
        hour = None

    return month, hour


class Handler(BaseHTTPRequestHandler):
    server_version = "MemoryChamber"
    sys_version = ""

    parser = None
    repo = None
    ai = None
    auth = None

    # ---------------- SECURITY & HTTP HELPERS ----------------

    def _client_ip(self) -> str:
        if TRUST_PROXY:
            xff = self.headers.get("X-Forwarded-For", "")
            if xff:
                return xff.split(",")[0].strip()
            xri = self.headers.get("X-Real-IP", "").strip()
            if xri:
                return xri
        return self.client_address[0]

    def _is_secure_request(self) -> bool:
        if COOKIE_SECURE_ENV == "true":
            return True
        if COOKIE_SECURE_ENV == "false":
            return False
        if TRUST_PROXY:
            proto = self.headers.get("X-Forwarded-Proto", "").lower()
            return proto == "https"
        return False

    def _get_session(self):
        cookie_header = self.headers.get("Cookie", "")
        if not cookie_header:
            return None
        cookie = SimpleCookie()
        try:
            cookie.load(cookie_header)
        except Exception:
            return None
        morsel = cookie.get(SESSION_COOKIE_NAME)
        if not morsel:
            return None
        return self.auth.verify_session(morsel.value)

    def _verify_csrf_and_origin(self, session: dict) -> bool:
        csrf_hdr = self.headers.get("X-CSRF-Token", "")
        if not csrf_hdr or not hmac.compare_digest(csrf_hdr, session["csrf_token"]):
            return False

        origin = self.headers.get("Origin")
        req_host = (self.headers.get("Host") or "").lower()
        allowed_env = {
            h.strip().lower()
            for h in os.getenv("ALLOWED_ORIGINS", "").split(",")
            if h.strip()
        }
        if origin:
            origin_host = urlparse(origin).netloc.lower()
            if origin_host != req_host and origin.lower() not in allowed_env:
                return False
        else:
            referer = self.headers.get("Referer")
            if referer:
                ref_parsed = urlparse(referer)
                ref_host = ref_parsed.netloc.lower()
                ref_origin = f"{ref_parsed.scheme}://{ref_host}".lower()
                if ref_host != req_host and ref_origin not in allowed_env:
                    return False
        return True

    def _send_security_headers(self, csp: str | None = None, no_store: bool = False, no_cache: bool = False):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        if csp:
            self.send_header("Content-Security-Policy", csp)
        if no_store:
            self.send_header("Cache-Control", "private, no-store")
        elif no_cache:
            self.send_header("Cache-Control", "no-cache, must-revalidate")

    def _safe_write(self, data: bytes) -> bool:
        try:
            self.wfile.write(data)
            return True
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            return False

    def _json(self, data, status: int = 200, extra_headers: dict | None = None):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._send_security_headers(no_store=True)
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self._safe_write(body)

    def _json_error(self, status: int, message: str, extra_headers: dict | None = None):
        self._json({"error": message}, status=status, extra_headers=extra_headers)

    def _read_body(self, max_bytes: int) -> bytes | None:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._json_error(411, "Content-Length header required")
            return None
        try:
            length = int(raw_len)
        except ValueError:
            self._json_error(400, "Invalid Content-Length")
            return None
        if length < 0:
            self._json_error(400, "Invalid Content-Length")
            return None
        if length > max_bytes:
            self._json_error(413, "Request payload too large")
            return None
        return self.rfile.read(length)

    def _read_json_body(self, max_bytes: int = MAX_JSON_BYTES) -> dict | None:
        raw = self._read_body(max_bytes)
        if raw is None:
            return None
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._json_error(400, "Invalid JSON payload")
            return None
        if not isinstance(data, dict):
            self._json_error(400, "JSON body must be an object")
            return None
        return data

    def _redirect(self, location: str):
        self.send_response(302)
        self.send_header("Location", location)
        self._send_security_headers(no_store=True)
        self.end_headers()

    def _build_session_cookie(self, value: str, max_age: int) -> str:
        parts = [
            f"{SESSION_COOKIE_NAME}={value}",
            "HttpOnly",
            "SameSite=Lax",
            "Path=/",
            f"Max-Age={max_age}",
        ]
        if self._is_secure_request():
            parts.append("Secure")
        return "; ".join(parts)

    def _serve_file(self, file_path: Path, csp: str | None = None, no_store: bool = False, no_cache: bool = False):
        ext = file_path.suffix.lower()
        mime_type = MIME_TYPES.get(ext, "application/octet-stream")
        file_size = file_path.stat().st_size
        range_header = self.headers.get("Range")

        if range_header and range_header.startswith("bytes="):
            try:
                range_val = range_header.split("=", 1)[1].split(",", 1)[0].strip()
                start_str, end_str = range_val.split("-", 1)
                start = int(start_str) if start_str else 0
                end = int(end_str) if end_str else file_size - 1

                if start < 0 or end < start or start >= file_size:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self._send_security_headers(no_store=no_store)
                    self.end_headers()
                    return

                end = min(end, file_size - 1)
                chunk_size = end - start + 1

                self.send_response(206)
                self.send_header("Content-Type", mime_type)
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                self.send_header("Content-Length", str(chunk_size))
                self.send_header("Accept-Ranges", "bytes")
                self._send_security_headers(csp=csp, no_store=no_store, no_cache=no_cache)
                self.end_headers()

                with open(file_path, "rb") as f:
                    f.seek(start)
                    self._safe_write(f.read(chunk_size))
                return
            except (ValueError, IndexError):
                pass

        self.send_response(200)
        self.send_header("Content-Type", mime_type)
        self.send_header("Content-Length", str(file_size))
        self.send_header("Accept-Ranges", "bytes")
        self._send_security_headers(csp=csp, no_store=no_store, no_cache=no_cache)
        self.end_headers()

        with open(file_path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                if not self._safe_write(chunk):
                    break

    def _resolve_safe_static(self, raw_path: str) -> Path | None:
        """Strictly resolve static asset paths inside STATIC_DIR, blocking traversal, dotfiles, and uploads."""
        decoded = unquote(raw_path)
        if "\x00" in decoded or "\\" in decoded:
            return None

        rel = decoded.lstrip("/")
        if not rel:
            rel = "index.html"

        parts = [p for p in rel.split("/") if p]
        if not parts:
            return None

        # Block hidden files (.env, .git, etc.), parent traversal, and legacy uploads under static/
        for seg in parts:
            if seg in (".", "..") or seg.startswith("."):
                return None
        if parts[0].lower() == "uploads":
            return None
        if parts[0].lower() == "static":
            parts = parts[1:]
            if not parts:
                return None

        candidate = STATIC_DIR.joinpath(*parts)
        if candidate.is_symlink():
            return None
        try:
            resolved = candidate.resolve(strict=True)
        except (OSError, RuntimeError):
            return None

        if not resolved.is_relative_to(STATIC_DIR):
            return None
        if resolved.is_symlink() or not resolved.is_file():
            return None
        if resolved.suffix.lower() not in ALLOWED_STATIC_EXTENSIONS:
            return None
        return resolved

    def _resolve_media_file(self, filename: str) -> Path | None:
        """Strictly resolve an uploaded media file from private or legacy upload directories."""
        if not filename or "\x00" in filename or "/" in filename or "\\" in filename:
            return None
        if not MEDIA_FILENAME_RE.match(filename):
            return None

        for base_dir in (PRIVATE_UPLOAD_DIR, LEGACY_STATIC_UPLOAD_DIR):
            if not base_dir.exists():
                continue
            try:
                resolved = (base_dir / filename).resolve(strict=True)
            except (OSError, RuntimeError):
                continue
            if resolved.is_relative_to(base_dir) and not resolved.is_symlink() and resolved.is_file():
                return resolved
        return None

    # ---------------- GET ----------------

    def do_GET(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        query_params = parse_qs(parsed.query)
        session = self._get_session()

        # Public auth status endpoint
        if path == "/api/auth/me":
            if not session:
                return self._json_error(401, "Authentication required")
            return self._json({
                "authenticated": True,
                "username": session["username"],
                "csrf_token": session["csrf_token"],
            })

        # Public login page
        if path == "/login":
            if session:
                return self._redirect("/")
            login_file = (STATIC_DIR / "login.html").resolve()
            if not login_file.is_file():
                return self._json_error(404, "Login page missing")
            return self._serve_file(login_file, csp=CSP_LOGIN, no_store=True)

        # Public audio controller & pre-login soundtrack assets
        is_public_audio_asset = (
            path == "/chamber-audio.js"
            or path.startswith("/static/audio/")
            or path.startswith("/audio/")
        )
        if is_public_audio_asset:
            audio_file = self._resolve_safe_static(path)
            if not audio_file:
                return self._json_error(404, "Audio asset not found")
            return self._serve_file(audio_file, no_cache=True)

        # Require authentication for ALL other routes (API, media, app HTML/JS/CSS/assets)
        if not session:
            if path.startswith("/api/"):
                return self._json_error(401, "Authentication required")
            if path == "/" or path.endswith(".html"):
                return self._redirect("/login")
            return self._json_error(401, "Authentication required")

        # Protected uploaded media endpoint
        if path.startswith("/api/media/"):
            raw_name = path[len("/api/media/"):]
            media_file = self._resolve_media_file(raw_name)
            if not media_file:
                return self._json_error(404, "Media not found")
            return self._serve_file(media_file, no_store=True)

        # API - Guardian Chamber Guide Host Note & Whispers (authenticated only)
        if path == "/api/guardian/host-note":
            years = self.repo.get_available_years()
            mode = query_params.get("mode", ["welcome"])[0]
            prev = query_params.get("prev", [""])[0]
            ai_client = self.ai or NvidiaClient()
            note = ai_client.generate_portal_host_note(
                years,
                mode="whisper" if mode == "whisper" else "welcome",
                previous_note=prev,
            )
            return self._json({"note": note, "state": "unlocked", "mode": mode})

        # API - Spoiler-free Ticket Hover Teaser (authenticated only)
        if path == "/api/guardian/teaser":
            year = query_params.get("year", [""])[0].strip()
            if not year or len(year) != 4 or not year.isdigit():
                return self._json_error(400, "Invalid or missing year")
            raw_stats = self.repo.get_recap_stats(year)
            ai_client = self.ai or NvidiaClient()
            teaser = ai_client.generate_ticket_teaser(year, raw_stats)
            return self._json({"year": year, "teaser": teaser})

        # 1. API - Stats
        if path == "/api/stats":
            stats = self.repo.get_stats()
            imports = self.repo.get_imports()
            return self._json({"stats": stats, "imports": imports})

        # API - Couple Personality Comparison
        if path == "/api/vs/personality":
            year = query_params.get("year", [""])[0].strip() or None
            personality_data = self.repo.get_personality_comparison(year=year)
            return self._json(personality_data)

        # API - Word Battle (A vs B)
        if path == "/api/vs":
            term_a = query_params.get("term_a", [""])[0].strip()
            term_b = query_params.get("term_b", [""])[0].strip()

            if not term_a or not term_b:
                return self._json_error(400, "Both term_a and term_b are required")

            battle_data = self.repo.get_word_comparison(term_a, term_b)

            if self.ai.is_configured:
                try:
                    ai_commentary = self.ai.generate_battle_commentary(
                        term_a, term_b, battle_data["term_a"], battle_data["term_b"]
                    )
                except Exception:
                    ai_commentary = "Could not generate AI commentary right now."
            else:
                ai_commentary = "AI commentary is unavailable (NVIDIA API key not set)."

            battle_data["ai_commentary"] = ai_commentary
            return self._json(battle_data)

        # 3. API - Recap Years
        if path == "/api/recap/years":
            years = self.repo.get_available_years()
            return self._json({"years": years})

        # 4. API - Recap Details
        if path == "/api/recap":
            year = query_params.get("year", [""])[0]
            if not year or len(year) != 4 or not year.isdigit():
                return self._json_error(400, "Invalid or missing year")

            raw_stats = self.repo.get_recap_stats(year)

            monthly = {f"{i:02d}": 0 for i in range(1, 13)}
            hourly = {f"{i:02d}": 0 for i in range(0, 24)}
            for ts in raw_stats["timestamps"]:
                m_val, h_val = extract_month_and_hour(ts)
                if m_val in monthly:
                    monthly[m_val] += 1
                if h_val in hourly:
                    hourly[h_val] += 1

            refresh = query_params.get("refresh", [""])[0] == "1"
            cache_key = f"recap:{year}"
            ai_recap = None if refresh else self.repo.get_ai_cache(cache_key)
            if ai_recap is None:
                sample = self.repo.get_recap_sample(year, limit=60)
                if self.ai.is_configured and sample:
                    try:
                        ai_recap = self.ai.generate_recap(year, sample)
                        if ai_recap and not ai_recap.startswith(("NVIDIA API Error:", "AI Recap is unavailable", "Could not generate")):
                            self.repo.set_ai_cache(cache_key, ai_recap)
                    except Exception:
                        ai_recap = "Could not generate AI recap right now."
                else:
                    ai_recap = "AI recap is not available (API key not set or no messages found)."

            stop_words = {
                "dan", "yang", "di", "ke", "dari", "ini", "itu", "aku", "kamu", "ya", "ga",
                "aja", "mau", "ada", "bisa", "kita", "udah", "lagi", "tapi", "gua", "lu",
                "lo", "the", "and", "to", "of", "a", "in", "is", "i", "you", "it", "for",
                "on", "that", "this", "me", "love", "sayang", "apa", "sih", "kok", "dulu",
                "kalau", "kalo", "nih", "tahu", "tau", "media", "omitted", "sticker",
                "image", "video", "audio", "document", "gif",
            }
            word_counts = {}
            with self.repo._connect() as c:
                like_patterns = (f"{year}-%", f"%/{year} %", f"%/{year[-2:]} %")
                rows = c.execute(
                    "SELECT text FROM messages WHERE sent_at LIKE ? OR sent_at LIKE ? OR sent_at LIKE ?",
                    like_patterns,
                ).fetchall()
                for r in rows:
                    if not r["text"]:
                        continue
                    words = re.findall(r"\b\w{3,15}\b", r["text"].lower())
                    for w in words:
                        if w not in stop_words and not w.isdigit():
                            word_counts[w] = word_counts.get(w, 0) + 1

            top_words = sorted(word_counts.items(), key=lambda x: x[1], reverse=True)[:15]

            return self._json({
                "year": year,
                "total_messages": raw_stats["total_messages"],
                "top_senders": raw_stats["top_senders"],
                "monthly": monthly,
                "hourly": hourly,
                "top_words": [{"word": w, "count": c} for w, c in top_words],
                "ai_recap": ai_recap,
            })

        # 5. API - On This Day
        if path == "/api/on-this-day":
            now = datetime.datetime.now()
            month = now.month
            day = now.day

            override_month = query_params.get("month", [None])[0]
            override_day = query_params.get("day", [None])[0]
            if override_month and override_day:
                try:
                    m_int = int(override_month)
                    d_int = int(override_day)
                    if 1 <= m_int <= 12 and 1 <= d_int <= 31:
                        month, day = m_int, d_int
                except ValueError:
                    pass

            messages = self.repo.get_on_this_day_messages(month, day)

            grouped = {}
            for m in messages:
                ts = m["sent_at"]
                yr = None
                iso_match = re.match(r"^(\d{4})", ts)
                if iso_match:
                    yr = iso_match.group(1)
                else:
                    slash_match = re.search(r"/(\d{4})\b", ts)
                    if slash_match:
                        yr = slash_match.group(1)
                    else:
                        slash_match2 = re.search(r"/(\d{2})\b", ts)
                        if slash_match2:
                            yr = "20" + slash_match2.group(1)

                if not yr:
                    continue
                grouped.setdefault(yr, []).append(m)

            memories = {yr: msgs[:8] for yr, msgs in grouped.items()}

            if memories:
                return self._json({
                    "type": "on_this_day",
                    "month": month,
                    "day": day,
                    "memories": memories,
                })
            rand = self.repo.get_random_memory(radius=3)
            return self._json({
                "type": "random",
                "month": month,
                "day": day,
                "anchor_id": rand.get("anchor_id"),
                "messages": rand.get("messages", []),
            })

        # API - Texting Chemistry Trivia
        if path == "/api/trivia":
            refresh = query_params.get("refresh", [""])[0] == "1"
            stats = self.repo.get_sender_stats()
            cache_key = "trivia:all"
            ai_trivia = None if refresh else self.repo.get_ai_cache(cache_key)
            if ai_trivia is None:
                samples = self.repo.get_sender_samples(limit=40)
                if self.ai.is_configured and samples:
                    try:
                        ai_trivia = self.ai.generate_personality_trivia(samples)
                        if ai_trivia and not ai_trivia.startswith(("NVIDIA API Error:", "AI Trivia is unavailable", "Could not generate")):
                            self.repo.set_ai_cache(cache_key, ai_trivia)
                    except Exception:
                        ai_trivia = "Could not generate personality profile right now."
                else:
                    ai_trivia = "AI profile is unavailable (API key not configured or no messages found)."

            return self._json({
                "stats": stats,
                "ai_trivia": ai_trivia,
            })

        # API - Conflict Summaries & Lessons
        if path == "/api/growth":
            refresh = query_params.get("refresh", [""])[0] == "1"
            cache_key = "growth:all"
            ai_growth = None if refresh else self.repo.get_ai_cache(cache_key)
            if ai_growth is None:
                samples = self.repo.get_conflict_samples(limit=30)
                if self.ai.is_configured and samples:
                    try:
                        ai_growth = self.ai.generate_conflict_summaries(samples)
                        if ai_growth and not ai_growth.startswith(("NVIDIA API Error:", "AI Analysis is unavailable", "Could not analyze")):
                            self.repo.set_ai_cache(cache_key, ai_growth)
                    except Exception:
                        ai_growth = "Could not analyze disagreements right now."
                else:
                    ai_growth = "Growth summaries are unavailable (API key not set or no messages found)."

            return self._json({"ai_growth": ai_growth})

        # API - Relationship Timeline
        if path == "/api/timeline":
            year = query_params.get("year", [""])[0].strip() or None
            refresh = query_params.get("refresh", [""])[0] == "1"
            cache_key = f"timeline:{year or 'all'}"
            ai_timeline = None if refresh else self.repo.get_ai_cache(cache_key)
            if ai_timeline is None:
                samples = self.repo.get_timeline_samples(limit=50, year=year)
                if self.ai.is_configured and samples:
                    try:
                        ai_timeline, is_ai = self.ai.generate_relationship_timeline_with_status(samples)
                        if is_ai:
                            self.repo.set_ai_cache(cache_key, ai_timeline)
                    except Exception:
                        ai_timeline = json.dumps(self.ai._fallback_timeline_from_samples(samples))
                elif samples:
                    ai_timeline = json.dumps(self.ai._fallback_timeline_from_samples(samples))
                else:
                    ai_timeline = json.dumps([])

            body = ai_timeline.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self._send_security_headers(no_store=True)
            self.end_headers()
            self._safe_write(body)
            return

        # API - Scrapbook Memories
        if path == "/api/memories":
            memories = self.repo.get_memories()
            return self._json(memories)

        if path.startswith("/api/"):
            return self._json_error(404, "Endpoint not found")

        # 6. Static Files (Authenticated Only, Strictly Contained)
        if path.endswith(".html") and path not in ("/index.html", "/"):
            tab_name = os.path.splitext(os.path.basename(path))[0]
            if tab_name in ("upload", "manage"):
                tab_name = "import"
            return self._redirect(f"/#{tab_name}")

        static_file = self._resolve_safe_static(path)
        if static_file:
            ext = static_file.suffix.lower()
            is_html = ext == ".html"
            is_asset_code = ext in (".js", ".css")
            return self._serve_file(
                static_file,
                csp=CSP_APP if is_html else None,
                no_store=is_html,
                no_cache=is_asset_code,
            )

        return self._json_error(404, "Not found")

    # ---------------- POST ----------------

    def do_POST(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        query_params = parse_qs(parsed.query)

        # Public login endpoint (rate-limited, fail-closed if no users configured)
        if path == "/api/auth/login":
            if not self.auth.has_configured_users():
                return self._json_error(
                    503,
                    "Server access is locked because no allowed users have been configured yet.",
                )

            client_ip = self._client_ip()
            allowed, retry_after = self.auth.rate_limiter.check_allowed(client_ip)
            if not allowed:
                return self._json_error(
                    429,
                    f"Too many failed login attempts. Try again in {retry_after} seconds.",
                    extra_headers={"Retry-After": str(retry_after)},
                )

            data = self._read_json_body(max_bytes=8192)
            if data is None:
                return

            username = str(data.get("username", "")).strip()
            password = str(data.get("password", ""))
            authed_user = self.auth.authenticate(username, password)
            if not authed_user:
                self.auth.rate_limiter.record_failure(client_ip)
                return self._json_error(401, "Invalid username or password.")

            self.auth.rate_limiter.record_success(client_ip)
            cookie_val, csrf_token, ttl = self.auth.create_session(authed_user)
            return self._json(
                {"ok": True, "username": authed_user, "csrf_token": csrf_token},
                extra_headers={"Set-Cookie": self._build_session_cookie(cookie_val, ttl)},
            )

        # Public Guardian LLM chat endpoint (rate-limited; never unlocks access; /decode-login handles entry)
        if path == "/login/chat":
            client_ip = self._client_ip()
            allowed, retry_after = self.auth.chat_rate_limiter.check_allowed(client_ip)
            if not allowed:
                return self._json_error(
                    429,
                    f"Too many messages too fast. Please wait {retry_after} seconds.",
                    extra_headers={"Retry-After": str(retry_after)},
                )
            self.auth.chat_rate_limiter.record_failure(client_ip)

            body_bytes = self._read_body(256 * 1024)
            if body_bytes is None:
                return

            try:
                payload = json.loads(body_bytes.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                logging.warning("Guardian LLM error: invalid JSON payload (%s)", exc)
                return self._json_error(400, "Invalid JSON request body.")

            if not isinstance(payload, dict):
                return self._json_error(400, "JSON body must be an object.")

            is_greeting = bool(payload.get("greeting"))
            raw_messages = payload.get("messages")
            single_msg = (payload.get("message") or "").strip() if isinstance(payload.get("message"), str) else ""

            cleaned_history = []
            if isinstance(raw_messages, list):
                for item in raw_messages[-16:]:
                    if not isinstance(item, dict):
                        continue
                    role = item.get("role")
                    content = item.get("content")
                    if role in ("user", "assistant") and isinstance(content, str) and content.strip():
                        cleaned_history.append({"role": role, "content": content.strip()[:1000]})

            if single_msg and (
                not cleaned_history
                or cleaned_history[-1]["role"] != "user"
                or cleaned_history[-1]["content"] != single_msg
            ):
                cleaned_history.append({"role": "user", "content": single_msg[:1000]})

            if not cleaned_history and not is_greeting:
                return self._json_error(400, "Message or conversation history is required.")

            ai_client = self.ai or NvidiaClient()
            if not ai_client.is_configured:
                logging.error("Guardian LLM error: NVIDIA_API_KEY is missing or unconfigured.")
                return self._json_error(
                    503,
                    "Guardian LLM is unconfigured: missing NVIDIA_API_KEY on the server.",
                )

            messages_for_llm = (
                cleaned_history
                if cleaned_history
                else [
                    {
                        "role": "user",
                        "content": (
                            "A visitor just approached the sealed chamber door. Greet them in character "
                            "as the Little Guardian and ask if they carry the sealed letter."
                        ),
                    }
                ]
            )

            session = self._get_session()
            requested_state = payload.get("state")
            guardian_state = "unlocked" if (session and requested_state == "unlocked") else "locked"
            mood_label = "Chamber Unlocked ♥" if guardian_state == "unlocked" else "✨ Guarding"

            try:
                reply_text = ai_client.chat_guardian(messages_for_llm, state=guardian_state)
                return self._json({
                    "ok": True,
                    "reply": reply_text,
                    "state": guardian_state,
                    "mood": mood_label,
                })
            except Exception as exc:
                logging.error("Guardian /login/chat error: %s", exc)
                return self._json_error(502, "The Guardian is resting right now. Please try again in a moment.")

        # Public Sealed-Letter Guardian login endpoint
        if path == "/decode-login":
            client_ip = self._client_ip()
            allowed, retry_after = self.auth.rate_limiter.check_allowed(client_ip)
            if not allowed:
                return self._json_error(
                    429,
                    f"Too many forged attempts. The gate is sealed for {retry_after} seconds.",
                    extra_headers={"Retry-After": str(retry_after)},
                )

            content_type = self.headers.get("Content-Type", "")
            body_bytes = self._read_body(15 * 1024 * 1024)
            if body_bytes is None:
                return

            fields, files = parse_multipart_form(body_bytes, content_type)
            uploaded = files.get("letter_file") or files.get("file") or (next(iter(files.values()), None))
            if not uploaded or not uploaded.get("content"):
                return self._json_error(400, "No sealed letter image was presented.")

            ext = os.path.splitext(os.path.basename(uploaded["filename"]))[1].lower()
            if ext not in (".png", ".jpg", ".jpeg"):
                self.auth.rate_limiter.record_failure(client_ip)
                return self._json(
                    {
                        "ok": False,
                        "error": "Only PNG or JPEG sealed letters are recognized by the Guardian.",
                    },
                    status=400,
                )

            ok, method = self.auth.verify_letter_image(uploaded["content"])
            if not ok:
                self.auth.rate_limiter.record_failure(client_ip)
                return self._json(
                    {
                        "ok": False,
                        "error": "A forgery! That image carries no valid Chamber seal. Step back from this sanctuary.",
                    },
                    status=401,
                )

            self.auth.rate_limiter.record_success(client_ip)
            cookie_val, csrf_token, ttl = self.auth.create_session(LETTER_SESSION_USER)

            history = None
            raw_history = fields.get("history")
            if raw_history:
                try:
                    parsed_hist = json.loads(raw_history)
                    if isinstance(parsed_hist, list):
                        history = parsed_hist
                except Exception:
                    history = None

            ai_client = self.ai or NvidiaClient()
            welcome_reply = ai_client.generate_unlocked_welcome(history)

            return self._json(
                {
                    "ok": True,
                    "state": "unlocked",
                    "mood": "Chamber Unlocked ♥",
                    "username": LETTER_SESSION_USER,
                    "csrf_token": csrf_token,
                    "method": method,
                    "redirect": "/",
                    "guardian_reply": welcome_reply,
                },
                extra_headers={"Set-Cookie": self._build_session_cookie(cookie_val, ttl)},
            )

        # Require authentication for all other POST routes
        session = self._get_session()
        if not session:
            return self._json_error(401, "Authentication required")

        # Require CSRF token & matching Origin on all authenticated POST routes
        if not self._verify_csrf_and_origin(session):
            return self._json_error(403, "Invalid or missing CSRF token")

        if path == "/api/auth/logout":
            self.auth.revoke_session(session["sid"])
            return self._json(
                {"ok": True},
                extra_headers={"Set-Cookie": self._build_session_cookie("", 0)},
            )

        if path == "/api/guardian/ask":
            data = self._read_json_body(max_bytes=16384)
            if data is None:
                return
            question = str(data.get("question", "")).strip()
            if not question:
                return self._json_error(400, "Please enter a question for the Guardian.")
            years = self.repo.get_available_years()
            latest_year = years[0] if years else "2026"
            year_stats = self.repo.get_recap_stats(latest_year) if years else None
            ai_client = self.ai or NvidiaClient()
            reply = ai_client.answer_guardian_usher_question(question, years, year_stats)
            return self._json({"ok": True, "reply": reply, "state": "unlocked"})
        
        if path == "/api/guardian/explain":
            data = self._read_json_body(max_bytes=32768)
            if data is None:
                return
            year = str(data.get("year") or "").strip()
            if not year or len(year) != 4 or not year.isdigit():
                years = self.repo.get_available_years()
                year = years[0] if years else "2026"
            target_type = str(data.get("target_type") or "slide").strip()
            target_key = str(data.get("target_key") or "0").strip()
            summary = data.get("summary")
            if not isinstance(summary, dict):
                summary = {}
            cache_key = f"guardian_explain:{year}:{target_type}:{target_key}"
            explanation = self.repo.get_ai_cache(cache_key)
            if explanation is None:
                ai_client = self.ai or NvidiaClient()
                explanation = ai_client.explain_recap_slide(year, target_key, summary)
                if ai_client.is_configured and explanation and "left plenty of clues here" not in explanation:
                    self.repo.set_ai_cache(cache_key, explanation)
            return self._json({"ok": True, "explanation": explanation, "state": "unlocked"})

        if path == "/api/import/delete":
            import_id_raw = query_params.get("id", [""])[0]
            try:
                import_id = int(import_id_raw)
            except ValueError:
                return self._json_error(400, "Missing or invalid import id")

            self.repo.delete_import(import_id)
            stats = self.repo.get_stats()
            return self._json({"ok": True, "stats": stats})

        if path == "/api/import":
            content_type = self.headers.get("Content-Type", "")
            body_bytes = self._read_body(MAX_IMPORT_BYTES)
            if body_bytes is None:
                return

            filename, file_content = parse_multipart(body_bytes, content_type)
            if not filename or file_content is None:
                filename = "upload.txt"
                file_content = body_bytes.decode("utf-8", errors="ignore")

            filename = os.path.basename(filename) or "upload.txt"
            if os.path.splitext(filename)[1].lower() not in (".txt", ""):
                return self._json_error(400, "Only .txt WhatsApp chat exports are allowed")

            messages = self.parser.parse(file_content)
            import_id = self.repo.create_import(filename, len(messages))
            self.repo.replace_messages_for_import(import_id, messages)
            stats = self.repo.get_stats()

            return self._json({
                "stats": stats,
                "message_count": len(messages),
                "filename": filename,
            })

        if path == "/api/memories/add":
            content_type = self.headers.get("Content-Type", "")
            body_bytes = self._read_body(MAX_UPLOAD_BYTES)
            if body_bytes is None:
                return

            fields, files = parse_multipart_form(body_bytes, content_type)
            title = fields.get("title", "").strip()
            date = fields.get("date", "").strip()
            description = fields.get("description", "").strip()

            if not title or not date:
                return self._json_error(400, "Missing title or date")

            photo_file = files.get("photo")
            photo_filename = None
            if photo_file:
                orig_filename = os.path.basename(photo_file["filename"])
                ext = os.path.splitext(orig_filename)[1].lower()
                if ext not in ALLOWED_MEDIA_EXTENSIONS:
                    return self._json_error(400, "Unsupported media file type")
                if not is_valid_media_bytes(ext, photo_file["content"]):
                    return self._json_error(400, "Invalid or corrupted media file content")

                unique_name = f"{uuid.uuid4().hex}{ext}"
                PRIVATE_UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
                filepath = (PRIVATE_UPLOAD_DIR / unique_name).resolve()
                if not filepath.is_relative_to(PRIVATE_UPLOAD_DIR):
                    return self._json_error(400, "Invalid upload destination")

                with open(filepath, "wb") as f:
                    f.write(photo_file["content"])

                photo_filename = unique_name

            self.repo.add_memory(title, date, description, photo_filename)
            return self._json({"ok": True})

        if path == "/api/memories/delete":
            memory_id_raw = query_params.get("id", [""])[0]
            try:
                memory_id = int(memory_id_raw)
            except ValueError:
                return self._json_error(400, "Missing or invalid memory id")

            photo_filename = self.repo.delete_memory(memory_id)
            if photo_filename:
                media_file = self._resolve_media_file(os.path.basename(photo_filename))
                if media_file:
                    try:
                        media_file.unlink()
                    except Exception as e:
                        print(f"Error removing file {media_file}: {e}")

            return self._json({"ok": True})

        return self._json_error(404, "Endpoint not found")


def init_dependencies(db_path: str | None = None):
    """Initialize repository, parser, AI client, and auth service on Handler."""
    resolved_db = db_path or os.getenv("DB_PATH", "data/chat_memory.db")
    Handler.parser = WhatsAppParser()
    Handler.repo = ChatRepository(db_path=resolved_db)
    Handler.ai = NvidiaClient()
    Handler.auth = AuthService(Handler.repo)


def main():
    init_dependencies()
    if Handler.auth.using_ephemeral_secret:
        print(
            "[SECURITY WARNING] SESSION_SECRET is not set (or < 32 chars) in .env. "
            "Using an ephemeral secret; sessions will reset on restart."
        )
    if Handler.auth.using_default_letter_secret:
        print(
            "[SECURITY WARNING] CHAMBER_LETTER_SECRET is still using the default value! "
            "Set a strong custom CHAMBER_LETTER_SECRET in .env before exposing this app publicly."
        )
    if os.getenv("REQUIRE_STRICT_SECRETS", "false").lower() == "true":
        if Handler.auth.using_ephemeral_secret or Handler.auth.using_default_letter_secret:
            raise SystemExit(
                "[SECURITY ABORT] REQUIRE_STRICT_SECRETS=true requires strong custom SESSION_SECRET (>=32 chars) and CHAMBER_LETTER_SECRET."
            )
    if not Handler.auth.has_configured_users():
        print(
            "[SECURITY NOTICE] No allowed users configured yet! Public access is locked.\n"
            "Run: .\\.venv\\Scripts\\python.exe manage_users.py add <username>"
        )
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Running on http://{HOST}:{PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()