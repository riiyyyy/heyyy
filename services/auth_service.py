import hashlib
import hmac
import json
import os
import re
import secrets
import struct
import threading
import time
import zlib


PBKDF2_ALGORITHM = "sha256"
PBKDF2_ITERATIONS = 310_000
SESSION_COOKIE_NAME = "menu_session"
USERNAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{2,32}$")
DEFAULT_LETTER_SECRET = "FOR_MY_SPECIAL_PERSON_ONLY_2026"
LETTER_SESSION_USER = "special_person"


def _extract_secret_candidate(text: str, expected_secret: str) -> str | None:
    """Extract a ChamberKey secret value from comment/EXIF/XMP text."""
    if not text:
        return None
    cleaned = text.strip("\x00\r\n\t ")
    if not cleaned:
        return None
    if hmac.compare_digest(cleaned, expected_secret):
        return cleaned

    if cleaned.startswith("{"):
        try:
            obj = json.loads(cleaned)
            if isinstance(obj, dict) and isinstance(obj.get("ChamberKey"), str):
                return obj["ChamberKey"]
        except Exception:
            pass

    for pattern in (
        r"<ChamberKey>([^<]+)</ChamberKey>",
        r'ChamberKey\s*=\s*"([^"]+)"',
        r"ChamberKey\s*[:=]\s*([^\s;,\r\n\x00]+)",
    ):
        m = re.search(pattern, cleaned)
        if m:
            return m.group(1).strip()
    return None


def _decode_png_chamber_key(data: bytes) -> str | None:
    """Read ChamberKey from PNG tEXt, zTXt, or iTXt metadata chunks."""
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return None
    offset = 8
    total = len(data)
    while offset + 12 <= total:
        length, chunk_type = struct.unpack(">I4s", data[offset : offset + 8])
        chunk_end = offset + 8 + length
        if chunk_end + 4 > total:
            break
        chunk_data = data[offset + 8 : chunk_end]
        offset = chunk_end + 4

        if chunk_type == b"tEXt" and b"\x00" in chunk_data:
            key, val = chunk_data.split(b"\x00", 1)
            if key.decode("latin-1", errors="ignore") == "ChamberKey":
                return val.decode("utf-8", errors="ignore")
        elif chunk_type == b"zTXt" and b"\x00" in chunk_data:
            key, rest = chunk_data.split(b"\x00", 1)
            if key.decode("latin-1", errors="ignore") == "ChamberKey" and len(rest) >= 1 and rest[0] == 0:
                try:
                    return zlib.decompress(rest[1:]).decode("utf-8", errors="ignore")
                except zlib.error:
                    return None
        elif chunk_type == b"iTXt" and b"\x00" in chunk_data:
            key, rest = chunk_data.split(b"\x00", 1)
            if key.decode("utf-8", errors="ignore") == "ChamberKey" and len(rest) >= 2:
                comp_flag = rest[0]
                parts = rest[2:].split(b"\x00", 2)
                if len(parts) == 3:
                    text_bytes = parts[2]
                    if comp_flag == 1:
                        try:
                            text_bytes = zlib.decompress(text_bytes)
                        except zlib.error:
                            return None
                    return text_bytes.decode("utf-8", errors="ignore")
        elif chunk_type == b"IEND":
            break
    return None


def _decode_exif_strings(exif_payload: bytes) -> list[str]:
    """Extract ASCII/UserComment/XPComment strings from a JPEG EXIF APP1 payload."""
    if not exif_payload.startswith(b"Exif\x00\x00") or len(exif_payload) < 14:
        return []
    tiff = exif_payload[6:]
    endian = "<" if tiff[:2] == b"II" else ">" if tiff[:2] == b"MM" else None
    if not endian:
        return []
    try:
        ifd_offset = struct.unpack(endian + "I", tiff[4:8])[0]
    except struct.error:
        return []

    strings: list[str] = []
    visited: set[int] = set()
    to_visit = [ifd_offset]

    while to_visit:
        cur = to_visit.pop(0)
        if cur in visited or cur + 2 > len(tiff):
            continue
        visited.add(cur)
        try:
            count = struct.unpack(endian + "H", tiff[cur : cur + 2])[0]
        except struct.error:
            continue

        for i in range(count):
            entry_pos = cur + 2 + i * 12
            if entry_pos + 12 > len(tiff):
                break
            tag, field_type, num_vals, val_or_off = struct.unpack(
                endian + "HHII", tiff[entry_pos : entry_pos + 12]
            )
            if tag == 0x8769:  # ExifIFD pointer
                to_visit.append(val_or_off)
                continue

            if tag not in (0x010E, 0x013B, 0x8298, 0x9286, 0x9C9C):
                continue

            type_size = {1: 1, 2: 1, 7: 1}.get(field_type)
            if not type_size:
                continue
            byte_len = num_vals * type_size
            if byte_len <= 0 or byte_len > 65536:
                continue
            if byte_len <= 4:
                raw_bytes = tiff[entry_pos + 8 : entry_pos + 8 + byte_len]
            else:
                if val_or_off + byte_len > len(tiff):
                    continue
                raw_bytes = tiff[val_or_off : val_or_off + byte_len]

            if tag == 0x9C9C:
                strings.append(raw_bytes.decode("utf-16le", errors="ignore"))
            elif tag == 0x9286 and raw_bytes.startswith(b"ASCII\x00\x00\x00"):
                strings.append(raw_bytes[8:].decode("utf-8", errors="ignore"))
            elif tag == 0x9286 and raw_bytes.startswith(b"UNICODE\x00"):
                strings.append(raw_bytes[8:].decode("utf-16be", errors="ignore"))
            else:
                strings.append(raw_bytes.decode("utf-8", errors="ignore"))
    return strings


def _decode_jpeg_secret(data: bytes, expected_secret: str) -> str | None:
    """Scan JPEG COM and APP1 (EXIF/XMP) segments for ChamberKey / secret."""
    if not data.startswith(b"\xff\xd8"):
        return None
    offset = 2
    total = len(data)
    while offset + 4 <= total:
        while offset < total and data[offset] != 0xFF:
            offset += 1
        while offset < total and data[offset] == 0xFF:
            offset += 1
        if offset >= total:
            break
        marker = data[offset]
        offset += 1

        if marker in (0xD9, 0xDA):  # EOI or SOS
            break
        if (0xD0 <= marker <= 0xD7) or marker in (0x00, 0x01):
            continue
        if offset + 2 > total:
            break
        seg_len = struct.unpack(">H", data[offset : offset + 2])[0]
        if seg_len < 2 or offset + seg_len > total:
            break
        seg_data = data[offset + 2 : offset + seg_len]
        offset += seg_len

        if marker == 0xFE:  # COM
            cand = _extract_secret_candidate(seg_data.decode("utf-8", errors="ignore"), expected_secret)
            if cand:
                return cand
        elif marker == 0xE1:  # APP1
            for s in _decode_exif_strings(seg_data):
                cand = _extract_secret_candidate(s, expected_secret)
                if cand:
                    return cand
            if b"ChamberKey" in seg_data or b"http://ns.adobe.com/xap/" in seg_data:
                cand = _extract_secret_candidate(seg_data.decode("utf-8", errors="ignore"), expected_secret)
                if cand:
                    return cand
    return None


def hash_password(password: str) -> str:
    """Hash a plaintext password using PBKDF2-HMAC-SHA256 with a random salt."""
    if not password or len(password) < 8:
        raise ValueError("Password must be at least 8 characters long.")
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac(PBKDF2_ALGORITHM, password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a password against a stored PBKDF2-HMAC-SHA256 hash in constant time."""
    if not password or not stored_hash:
        return False
    parts = stored_hash.split("$")
    if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
        return False
    try:
        iterations = int(parts[1])
        if iterations < 100_000:
            return False
        salt = bytes.fromhex(parts[2])
        expected = bytes.fromhex(parts[3])
    except (ValueError, TypeError):
        return False

    actual = hashlib.pbkdf2_hmac(PBKDF2_ALGORITHM, password.encode("utf-8"), salt, iterations)
    return hmac.compare_digest(actual, expected)


class LoginRateLimiter:
    """In-memory per-IP login rate limiter to mitigate brute-force attempts."""

    def __init__(self, max_attempts: int = 5, window_seconds: int = 900):
        self.max_attempts = max(1, max_attempts)
        self.window_seconds = max(30, window_seconds)
        self._attempts: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def _prune(self, key: str, now: float) -> list[float]:
        cutoff = now - self.window_seconds
        recent = [ts for ts in self._attempts.get(key, []) if ts > cutoff]
        if recent:
            self._attempts[key] = recent
        else:
            self._attempts.pop(key, None)
        return recent

    def check_allowed(self, client_ip: str) -> tuple[bool, int]:
        """Return (is_allowed, retry_after_seconds)."""
        now = time.time()
        with self._lock:
            recent = self._prune(client_ip, now)
            if len(recent) >= self.max_attempts:
                retry_after = max(1, int(self.window_seconds - (now - recent[0])))
                return False, retry_after
            return True, 0

    def record_failure(self, client_ip: str) -> None:
        now = time.time()
        with self._lock:
            recent = self._prune(client_ip, now)
            recent.append(now)
            self._attempts[client_ip] = recent
            if len(self._attempts) > 5000:
                for k in list(self._attempts.keys()):
                    self._prune(k, now)

    def record_success(self, client_ip: str) -> None:
        with self._lock:
            self._attempts.pop(client_ip, None)


class AuthService:
    """Manages allowlisted user authentication, signed revocable sessions, and CSRF tokens."""

    def __init__(self, repo):
        self.repo = repo
        env_secret = os.getenv("SESSION_SECRET", "").strip()
        if len(env_secret) >= 32:
            self._secret = env_secret.encode("utf-8")
            self.using_ephemeral_secret = False
        else:
            self._secret = secrets.token_bytes(32)
            self.using_ephemeral_secret = True

        self.session_ttl = max(300, int(os.getenv("SESSION_TTL_SECONDS", "604800")))
        self.expected_letter_secret = os.getenv("CHAMBER_LETTER_SECRET", DEFAULT_LETTER_SECRET).strip()
        self.using_default_letter_secret = self.expected_letter_secret == DEFAULT_LETTER_SECRET
        self.rate_limiter = LoginRateLimiter(
            max_attempts=int(os.getenv("LOGIN_MAX_ATTEMPTS", "5")),
            window_seconds=int(os.getenv("LOGIN_WINDOW_SECONDS", "900")),
        )
        self.chat_rate_limiter = LoginRateLimiter(
            max_attempts=int(os.getenv("CHAT_MAX_ATTEMPTS", "20")),
            window_seconds=int(os.getenv("CHAT_WINDOW_SECONDS", "120")),
        )

    def _load_allowed_letter_hashes(self) -> set[str]:
        raw = os.getenv("CHAMBER_LETTER_SHA256", "").strip()
        if not raw:
            return set()
        hashes: set[str] = set()
        for part in re.split(r"[;,]", raw):
            h = part.strip().lower()
            if re.fullmatch(r"[0-9a-f]{64}", h):
                hashes.add(h)
        return hashes

    def verify_letter_image(self, file_bytes: bytes) -> tuple[bool, str]:
        """Verify an uploaded PNG or JPEG sealed letter via metadata ChamberKey or SHA-256 fallback."""
        if not file_bytes or len(file_bytes) < 12:
            return False, "Empty or unreadable image."

        is_png = file_bytes.startswith(b"\x89PNG\r\n\x1a\n")
        is_jpeg = file_bytes.startswith(b"\xff\xd8")
        if not (is_png or is_jpeg):
            return False, "Only valid PNG or JPEG sealed letters are accepted."

        expected = self.expected_letter_secret
        if expected:
            decoded_key = (
                _decode_png_chamber_key(file_bytes)
                if is_png
                else _decode_jpeg_secret(file_bytes, expected)
            )
            if decoded_key and hmac.compare_digest(decoded_key.strip(), expected):
                return True, "metadata"

        file_hash = hashlib.sha256(file_bytes).hexdigest().lower()
        for allowed_hash in self._load_allowed_letter_hashes():
            if hmac.compare_digest(file_hash, allowed_hash):
                return True, "sha256"

        return False, "Sealed cipher mismatch."

    def _load_env_users(self) -> dict[str, str]:
        """Parse AUTH_USERS env var (`user1:hash1,user2:hash2` or `;`-separated)."""
        raw = os.getenv("AUTH_USERS", "").strip()
        if not raw:
            return {}
        users: dict[str, str] = {}
        for entry in re.split(r"[;,]", raw):
            entry = entry.strip()
            if not entry or ":" not in entry:
                continue
            username, pwd_hash = entry.split(":", 1)
            username = username.strip().lower()
            pwd_hash = pwd_hash.strip()
            if USERNAME_PATTERN.match(username) and pwd_hash.startswith("pbkdf2_sha256$"):
                users[username] = pwd_hash
        return users

    def _get_user_hash(self, username: str) -> str | None:
        norm = username.strip().lower()
        if not USERNAME_PATTERN.match(norm):
            return None

        env_users = self._load_env_users()
        if norm in env_users:
            return env_users[norm]

        with self.repo._connect() as c:
            row = c.execute(
                "SELECT password_hash FROM users WHERE LOWER(username) = ? AND is_active = 1",
                (norm,),
            ).fetchone()
            return row["password_hash"] if row else None

    def has_configured_users(self) -> bool:
        """Return True only when at least one active user is configured."""
        if self._load_env_users():
            return True
        with self.repo._connect() as c:
            row = c.execute("SELECT 1 FROM users WHERE is_active = 1 LIMIT 1").fetchone()
            return row is not None

    def authenticate(self, username: str, password: str) -> str | None:
        """Validate credentials against allowlisted users. Returns canonical username or None."""
        norm = (username or "").strip().lower()
        stored_hash = self._get_user_hash(norm)
        if not stored_hash:
            # Perform dummy PBKDF2 work to reduce timing discrepancies on unknown usernames
            hashlib.pbkdf2_hmac(PBKDF2_ALGORITHM, (password or "").encode("utf-8"), b"dummy_salt_value", PBKDF2_ITERATIONS)
            return None
        if verify_password(password, stored_hash):
            return norm
        return None

    def _sign(self, payload: str) -> str:
        return hmac.new(self._secret, payload.encode("utf-8"), hashlib.sha256).hexdigest()

    def create_session(self, username: str) -> tuple[str, str, int]:
        """Create a persisted, HMAC-signed session and return (cookie_value, csrf_token, max_age)."""
        sid = secrets.token_urlsafe(24)
        csrf_token = secrets.token_urlsafe(24)
        now = int(time.time())
        expires_at = now + self.session_ttl

        with self.repo._connect() as c:
            c.execute("DELETE FROM sessions WHERE expires_at <= ? OR revoked = 1", (now,))
            c.execute(
                "INSERT INTO sessions (sid, username, csrf_token, expires_at, revoked) VALUES (?, ?, ?, ?, 0)",
                (sid, username, csrf_token, expires_at),
            )

        payload = f"{sid}.{expires_at}"
        sig = self._sign(payload)
        return f"{payload}.{sig}", csrf_token, self.session_ttl

    def verify_session(self, cookie_value: str | None) -> dict | None:
        """Verify cookie signature, DB session state, expiry, and user allowlist membership."""
        if not cookie_value:
            return None
        parts = cookie_value.split(".")
        if len(parts) != 3:
            return None
        sid, exp_str, sig = parts
        if not sid or not exp_str.isdigit() or not sig:
            return None

        payload = f"{sid}.{exp_str}"
        expected_sig = self._sign(payload)
        if not hmac.compare_digest(sig, expected_sig):
            return None

        now = int(time.time())
        if int(exp_str) <= now:
            return None

        with self.repo._connect() as c:
            row = c.execute(
                "SELECT sid, username, csrf_token, expires_at, revoked FROM sessions WHERE sid = ?",
                (sid,),
            ).fetchone()

        if not row or row["revoked"] or row["expires_at"] <= now:
            return None

        # Ensure user is still allowlisted / active (or authenticated via sealed letter)
        if row["username"] == LETTER_SESSION_USER:
            if not self.expected_letter_secret and not self._load_allowed_letter_hashes():
                return None
        elif self._get_user_hash(row["username"]) is None:
            return None

        return {
            "sid": row["sid"],
            "username": row["username"],
            "csrf_token": row["csrf_token"],
            "expires_at": row["expires_at"],
        }

    def revoke_session(self, sid: str) -> None:
        if not sid:
            return
        with self.repo._connect() as c:
            c.execute("UPDATE sessions SET revoked = 1 WHERE sid = ?", (sid,))

    def revoke_user_sessions(self, username: str) -> None:
        norm = (username or "").strip().lower()
        with self.repo._connect() as c:
            c.execute("UPDATE sessions SET revoked = 1 WHERE LOWER(username) = ?", (norm,))

    def add_db_user(self, username: str, password: str) -> str:
        norm = (username or "").strip().lower()
        if not USERNAME_PATTERN.match(norm):
            raise ValueError("Username must be 2-32 chars (letters, numbers, _, ., -).")
        pwd_hash = hash_password(password)
        with self.repo._connect() as c:
            c.execute(
                """
                INSERT INTO users (username, password_hash, is_active)
                VALUES (?, ?, 1)
                ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, is_active = 1
                """,
                (norm, pwd_hash),
            )
        self.revoke_user_sessions(norm)
        return norm

    def remove_db_user(self, username: str) -> bool:
        norm = (username or "").strip().lower()
        with self.repo._connect() as c:
            cur = c.execute("DELETE FROM users WHERE LOWER(username) = ?", (norm,))
            deleted = cur.rowcount > 0
        self.revoke_user_sessions(norm)
        return deleted

    def list_users(self) -> list[dict]:
        env_users = self._load_env_users()
        result = [{"username": u, "source": ".env"} for u in sorted(env_users)]
        with self.repo._connect() as c:
            rows = c.execute(
                "SELECT username, is_active, created_at FROM users ORDER BY username ASC"
            ).fetchall()
            for r in rows:
                result.append({
                    "username": r["username"],
                    "source": "database",
                    "active": bool(r["is_active"]),
                    "created_at": r["created_at"],
                })
        return result
