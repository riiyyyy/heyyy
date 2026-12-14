import sqlite3
import time
from pathlib import Path


class ChatRepository:
    def __init__(self, db_path="data/chat_memory.db"):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    # ---------------- IMPORT ----------------

    def create_import(self, filename, count):
        with self._connect() as c:
            cur = c.execute(
                "INSERT INTO imports (filename, message_count) VALUES (?, ?)",
                (filename, count),
            )
            return cur.lastrowid

    def replace_messages_for_import(self, import_id, messages):
        with self._connect() as c:
            c.executemany(
                """
                INSERT INTO messages (import_id, sent_at, sender, text, source_line)
                VALUES (?, ?, ?, ?, ?)
                """,
                [
                    (import_id, m.sent_at, m.sender, m.text, m.source_line)
                    for m in messages
                ],
            )

    def delete_import(self, import_id):
        with self._connect() as c:
            c.execute("DELETE FROM messages WHERE import_id = ?", (import_id,))
            c.execute("DELETE FROM imports WHERE id = ?", (import_id,))

    # ---------------- SEARCH ----------------

    def search_messages(self, query, limit=10):
        terms = [t for t in query.lower().split() if len(t) > 1]
        if not terms:
            return []

        where = " OR ".join(["LOWER(text) LIKE ?"] * len(terms))
        params = [f"%{t}%" for t in terms]

        with self._connect() as c:
            rows = c.execute(
                f"""
                SELECT *
                FROM messages
                WHERE {where}
                ORDER BY sent_at DESC
                LIMIT ?
                """,
                params + [limit],
            ).fetchall()

        return [dict(r) for r in rows]

    def get_context_window(self, message_ids, radius=2):
        if not message_ids:
            return {}

        ctx = {}

        with self._connect() as c:
            for mid in message_ids:
                anchor = c.execute(
                    "SELECT * FROM messages WHERE id=?",
                    (mid,),
                ).fetchone()

                if not anchor:
                    continue

                rows = c.execute(
                    """
                    SELECT *
                    FROM messages
                    WHERE import_id = ?
                      AND id BETWEEN ? AND ?
                    ORDER BY id ASC
                    """,
                    (anchor["import_id"], mid - radius, mid + radius),
                ).fetchall()

                ctx[mid] = [dict(r) for r in rows]

        return ctx

    # ---------------- STATS ----------------

    def get_stats(self):
        with self._connect() as c:
            row = c.execute(
                "SELECT COUNT(*) as message_count, COUNT(DISTINCT sender) as sender_count FROM messages"
            ).fetchone()
            return dict(row) if row else {"message_count": 0, "sender_count": 0}

    def get_imports(self):
        with self._connect() as c:
            rows = c.execute(
                "SELECT id, filename, message_count, imported_at FROM imports ORDER BY id DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    # ---------------- RECAP ----------------

    def get_available_years(self):
        with self._connect() as c:
            rows = c.execute(
                "SELECT DISTINCT substr(sent_at, 1, 10) as prefix FROM messages"
            ).fetchall()
            years = []
            import re
            for r in rows:
                prefix = r["prefix"]
                if not prefix:
                    continue
                # Remove any trailing space or time characters
                date_part = prefix.split()[0]
                parts = re.split(r'[/-]', date_part)
                if not parts or len(parts) < 3:
                    continue
                # Check if first part is YYYY
                if len(parts[0]) == 4 and parts[0].isdigit():
                    years.append(parts[0])
                # Check if third part is YYYY
                elif len(parts[2]) == 4 and parts[2].isdigit():
                    years.append(parts[2])
                # Check if third part is YY
                elif len(parts[2]) == 2 and parts[2].isdigit():
                    years.append("20" + parts[2])
            return sorted(list(set(years)), reverse=True)

    def get_recap_stats(self, year):
        like_patterns = (f"{year}-%", f"%/{year} %", f"%/{year[-2:]} %")
        where_clause = "sent_at LIKE ? OR sent_at LIKE ? OR sent_at LIKE ?"
        
        with self._connect() as c:
            total = c.execute(
                f"SELECT COUNT(*) FROM messages WHERE {where_clause}",
                like_patterns
            ).fetchone()[0]
            
            senders = c.execute(
                f"""
                SELECT sender, COUNT(*) as msg_count 
                FROM messages 
                WHERE {where_clause}
                GROUP BY sender 
                ORDER BY msg_count DESC
                """,
                like_patterns
            ).fetchall()
            
            timestamps = c.execute(
                f"SELECT sent_at FROM messages WHERE {where_clause}",
                like_patterns
            ).fetchall()
            
            return {
                "total_messages": total,
                "top_senders": [dict(s) for s in senders],
                "timestamps": [t["sent_at"] for t in timestamps]
            }

    _SIGNAL_KEYWORDS = (
        "sayang", "cinta", "love", "kangen", "miss", "maaf", "sorry",
        "selamat", "happy", "anniv", "ulang tahun", "jalan", "nonton",
        "makan", "liburan", "trip", "ketemu", "rumah", "janji", "foto",
        "first", "terima kasih", "makasih", "semangat", "bangga",
    )
    _NOISE_MARKERS = (
        "<media omitted>", "image omitted", "video omitted",
        "sticker omitted", "audio omitted", "pesan ini dihapus",
        "this message was deleted", "null",
    )

    @classmethod
    def _score_message_signal(cls, text: str) -> int:
        if not text:
            return -1
        cleaned = text.strip()
        lower = cleaned.lower()
        if len(cleaned) < 12 or lower in cls._NOISE_MARKERS:
            return -1
        if any(marker in lower for marker in cls._NOISE_MARKERS):
            return -1
        score = min(len(cleaned), 180) // 12
        score += sum(8 for kw in cls._SIGNAL_KEYWORDS if kw in lower)
        if "?" in cleaned or "!" in cleaned:
            score += 2
        return score

    @classmethod
    def _pick_high_signal_buckets(cls, rows, limit: int):
        valid = []
        for r in rows:
            item = dict(r)
            sc = cls._score_message_signal(item.get("text") or "")
            if sc >= 0:
                valid.append((sc, item))
        if not valid:
            return [dict(r) for r in rows[:limit]]
        if len(valid) <= limit:
            return [item for _, item in valid]

        selected = []
        bucket_size = len(valid) / limit
        for i in range(limit):
            start = int(i * bucket_size)
            end = max(start + 1, int((i + 1) * bucket_size))
            bucket = valid[start:end]
            _, best_item = max(bucket, key=lambda pair: pair[0])
            selected.append(best_item)
        return selected

    def get_recap_sample(self, year, limit=60):
        like_patterns = (f"{year}-%", f"%/{year} %", f"%/{year[-2:]} %")
        where_clause = "sent_at LIKE ? OR sent_at LIKE ? OR sent_at LIKE ?"
        with self._connect() as c:
            rows = c.execute(
                f"""
                SELECT sender, text, sent_at
                FROM messages
                WHERE length(text) >= 12 AND ({where_clause})
                ORDER BY id ASC
                """,
                like_patterns,
            ).fetchall()
            return self._pick_high_signal_buckets(rows, limit)

    # ---------------- NOSTALGIA ----------------

    def get_on_this_day_messages(self, month, day):
        iso_pattern = f"%-{month:02d}-{day:02d}%"
        slash_pattern = f"{day:02d}/{month:02d}/%"
        
        with self._connect() as c:
            rows = c.execute(
                """
                SELECT id, sent_at, sender, text, import_id
                FROM messages
                WHERE sent_at LIKE ? OR sent_at LIKE ?
                ORDER BY sent_at ASC
                """,
                (iso_pattern, slash_pattern)
            ).fetchall()
            return [dict(r) for r in rows]

    def get_random_memory(self, radius=3):
        with self._connect() as c:
            row = c.execute("SELECT id FROM messages ORDER BY RANDOM() LIMIT 1").fetchone()
            if not row:
                return {}
            mid = row["id"]
            ctx = self.get_context_window([mid], radius=radius)
            return {
                "anchor_id": mid,
                "messages": ctx.get(mid, [])
            }

    # ---------------- TRIVIA & SENDER STATS ----------------

    def get_sender_samples(self, limit=40):
        with self._connect() as c:
            senders_rows = c.execute("SELECT DISTINCT sender FROM messages").fetchall()
            senders = [r["sender"] for r in senders_rows if r["sender"]]

            samples = {}
            for s in senders:
                rows = c.execute(
                    "SELECT text, sent_at FROM messages WHERE sender = ? AND length(text) >= 15 ORDER BY id ASC",
                    (s,),
                ).fetchall()
                samples[s] = self._pick_high_signal_buckets(rows, limit)
            return samples

    def get_sender_stats(self):
        with self._connect() as c:
            senders_rows = c.execute("SELECT DISTINCT sender FROM messages").fetchall()
            senders = [r["sender"] for r in senders_rows]
            
            stats = {}
            for s in senders:
                total = c.execute("SELECT COUNT(*) FROM messages WHERE sender = ?", (s,)).fetchone()[0]
                avg_len = c.execute("SELECT AVG(length(text)) FROM messages WHERE sender = ?", (s,)).fetchone()[0]
                
                stats[s] = {
                    "total_messages": total,
                    "avg_length": round(avg_len or 0, 1)
                }
            return stats

    # ---------------- GROWTH & CONFLICTS ----------------

    def get_conflict_samples(self, limit=40):
        # Indonesian and English keywords relating to arguments, apologies, or hurt feelings
        keywords = ['marah', 'kesel', 'kecewa', 'berantem', 'debat', 'maaf', 'nangis', 'sedih', 'salah', 'fight', 'sorry', 'angry', 'upset', 'hurt', 'sad', 'argument', 'selesaikan', 'masalah']
        
        terms = [f"%{k}%" for k in keywords]
        where_clause = " OR ".join(["LOWER(text) LIKE ?"] * len(keywords))
        
        with self._connect() as c:
            rows = c.execute(
                f"""
                SELECT id, sent_at, sender, text, import_id
                FROM messages
                WHERE {where_clause}
                ORDER BY sent_at DESC
                LIMIT ?
                """,
                terms + [limit]
            ).fetchall()
            
            events = []
            seen_ids = set()
            for r in rows:
                mid = r["id"]
                if mid in seen_ids:
                    continue
                # Fetch context window
                ctx_rows = c.execute(
                    """
                    SELECT id, sent_at, sender, text
                    FROM messages
                    WHERE import_id = ? AND id BETWEEN ? AND ?
                    ORDER BY id ASC
                    """,
                    (r["import_id"], mid - 4, mid + 4)
                ).fetchall()
                
                for cr in ctx_rows:
                    seen_ids.add(cr["id"])
                    
                events.append([dict(cr) for cr in ctx_rows])
            return events

    def get_timeline_samples(self, limit=50, year=None):
        with self._connect() as c:
            if year:
                like_patterns = (f"{year}-%", f"%/{year} %", f"%/{year[-2:]} %")
                rows = c.execute(
                    "SELECT id, sent_at, sender, text FROM messages "
                    "WHERE length(text) > 12 AND (sent_at LIKE ? OR sent_at LIKE ? OR sent_at LIKE ?) "
                    "ORDER BY id ASC",
                    like_patterns,
                ).fetchall()
            else:
                rows = c.execute(
                    "SELECT id, sent_at, sender, text FROM messages WHERE length(text) > 12 ORDER BY id ASC"
                ).fetchall()

            return self._pick_high_signal_buckets(rows, limit)

    # ---------------- SWEET MOMENTS & POSTCARDS ----------------

    def get_random_sweet_segment(self):
        keywords = ['sayang', 'cinta', 'love', 'kangen', 'miss', 'gemes', 'cantik', 'ganteng', 'muah', 'hug', 'kiss']
        where_clause = " OR ".join(["LOWER(text) LIKE ?"] * len(keywords))
        terms = [f"%{k}%" for k in keywords]
        
        with self._connect() as c:
            # Find a random anchor message containing sweet keywords
            row = c.execute(
                f"""
                SELECT id, import_id, sent_at
                FROM messages
                WHERE {where_clause}
                ORDER BY RANDOM()
                LIMIT 1
                """,
                terms
            ).fetchone()
            
            if not row:
                # Fallback: get any random message if no keywords found
                row = c.execute("SELECT id, import_id, sent_at FROM messages ORDER BY RANDOM() LIMIT 1").fetchone()
                if not row:
                    return []
            
            mid = row["id"]
            # Fetch surrounding context window
            ctx_rows = c.execute(
                """
                SELECT id, sent_at, sender, text
                FROM messages
                WHERE import_id = ? AND id BETWEEN ? AND ?
                ORDER BY id ASC
                """,
                (row["import_id"], mid - 3, mid + 3)
            ).fetchall()
            
            return [dict(cr) for cr in ctx_rows]

    # ---------------- SCRAPBOOK MEMORIES ----------------

    def get_memories(self):
        with self._connect() as c:
            rows = c.execute(
                """
                SELECT id, title, date, description, photo_filename, created_at
                FROM memories
                ORDER BY date ASC, id ASC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    def add_memory(self, title, date, description, photo_filename):
        with self._connect() as c:
            c.execute(
                """
                INSERT INTO memories (title, date, description, photo_filename)
                VALUES (?, ?, ?, ?)
                """,
                (title, date, description, photo_filename)
            )

    def delete_memory(self, memory_id):
        with self._connect() as c:
            row = c.execute(
                "SELECT photo_filename FROM memories WHERE id = ?",
                (memory_id,)
            ).fetchone()
            photo_filename = row["photo_filename"] if row else None
            
            c.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
            return photo_filename

    # ---------------- WORD COMPARISON & PERSONALITY ----------------

    def get_word_comparison(self, term_a, term_b, sample_limit=5):
        def analyze_term(term):
            if not term:
                return {"term": "", "total_occurrences": 0, "by_sender": {}, "samples": []}
            
            term_lower = term.lower()
            with self._connect() as c:
                rows = c.execute(
                    "SELECT sender, text, sent_at FROM messages WHERE text LIKE ? ORDER BY sent_at DESC",
                    (f"%{term}%",)
                ).fetchall()
            
            total_occurrences = 0
            by_sender = {}
            samples = []
            
            for r in rows:
                text = r["text"] or ""
                sender = r["sender"] or "Unknown"
                
                count = text.lower().count(term_lower)
                if count > 0:
                    total_occurrences += count
                    by_sender[sender] = by_sender.get(sender, 0) + count
                    if len(samples) < sample_limit:
                        samples.append({
                            "sender": sender,
                            "text": text,
                            "sent_at": r["sent_at"]
                        })
            
            return {
                "term": term,
                "total_occurrences": total_occurrences,
                "by_sender": by_sender,
                "samples": samples
            }
            
        return {
            "term_a": analyze_term(term_a),
            "term_b": analyze_term(term_b)
        }

    def get_personality_comparison(self, year=None):
        def extract_hour(sent_at):
            if not sent_at:
                return None
            import re
            iso_match = re.match(r'^\d{4}-\d{2}-\d{2}T(\d{2})', sent_at)
            if iso_match:
                return int(iso_match.group(1))

            parts = sent_at.split()
            if len(parts) < 2:
                return None
            time_part = parts[1]
            time_sub = time_part.split(':')
            if not time_sub or not time_sub[0].isdigit():
                time_sub = time_part.split('.')
            if not time_sub or not time_sub[0].isdigit():
                return None

            hour = int(time_sub[0])
            lower_ts = sent_at.lower()
            if "pm" in lower_ts:
                if hour < 12:
                    hour += 12
            elif "am" in lower_ts:
                if hour == 12:
                    hour = 0
            return hour

        with self._connect() as c:
            if year:
                like_patterns = (f"{year}-%", f"%/{year} %", f"%/{year[-2:]} %")
                rows = c.execute(
                    "SELECT sender, text, sent_at FROM messages WHERE sent_at LIKE ? OR sent_at LIKE ? OR sent_at LIKE ?",
                    like_patterns,
                ).fetchall()
            else:
                rows = c.execute("SELECT sender, text, sent_at FROM messages").fetchall()

        sender_counts = {}
        for r in rows:
            s = r["sender"]
            if s:
                sender_counts[s] = sender_counts.get(s, 0) + 1

        if not sender_counts:
            return {"volume": {}, "schedule": {}, "vibe": {}}

        senders = sorted(sender_counts.keys(), key=lambda s: sender_counts[s], reverse=True)
        # Keep Fakhri as sender_a and Ciciiii as sender_b when present for consistent labeling
        for idx, s in enumerate(senders):
            if "fakhri" in s.lower() and idx != 0:
                senders.insert(0, senders.pop(idx))
                break

        stats = {
            s: {
                "sender": s,
                "msg_count": 0,
                "word_count": 0,
                "avg_words": 0,
                "night_count": 0,
                "day_count": 0,
                "love_words": 0,
                "question_count": 0,
            }
            for s in senders
        }

        romantic_keywords = ("sayang", "cinta", "love", "kangen", "miss", "❤️", "🩷", "😘", "🥰")

        for r in rows:
            sender = r["sender"]
            if not sender or sender not in stats:
                continue
            text = r["text"] or ""
            text_lower = text.lower()
            sent_at = r["sent_at"]

            stats[sender]["msg_count"] += 1
            stats[sender]["word_count"] += len(text.split())

            h = extract_hour(sent_at)
            if h is not None:
                if h >= 22 or h < 5:
                    stats[sender]["night_count"] += 1
                else:
                    stats[sender]["day_count"] += 1

            stats[sender]["love_words"] += sum(text_lower.count(k) for k in romantic_keywords)
            if "?" in text:
                stats[sender]["question_count"] += text.count("?")

        for s in senders:
            mc = stats[s]["msg_count"]
            stats[s]["avg_words"] = round(stats[s]["word_count"] / mc, 1) if mc > 0 else 0

        s_a = stats[senders[0]]
        s_b = stats[senders[1]] if len(senders) > 1 else {
            "sender": "Partner",
            "msg_count": 0,
            "avg_words": 0,
            "night_count": 0,
            "day_count": 0,
            "love_words": 0,
            "question_count": 0,
        }

        return {
            "volume": {
                "sender_a": {"sender": s_a["sender"], "msg_count": s_a["msg_count"], "avg_words": s_a["avg_words"]},
                "sender_b": {"sender": s_b["sender"], "msg_count": s_b["msg_count"], "avg_words": s_b["avg_words"]},
            },
            "schedule": {
                "sender_a": {"sender": s_a["sender"], "night_count": s_a["night_count"], "day_count": s_a["day_count"]},
                "sender_b": {"sender": s_b["sender"], "night_count": s_b["night_count"], "day_count": s_b["day_count"]},
            },
            "vibe": {
                "sender_a": {"sender": s_a["sender"], "love_words": s_a["love_words"], "question_count": s_a["question_count"]},
                "sender_b": {"sender": s_b["sender"], "love_words": s_b["love_words"], "question_count": s_b["question_count"]},
            },
        }

    # ---------------- AI RESPONSE CACHE ----------------

    def get_messages_version(self) -> str:
        with self._connect() as c:
            row = c.execute("SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM messages").fetchone()
            return f"{row['cnt']}:{row['max_id']}"

    def get_ai_cache(self, cache_key: str) -> str | None:
        current_version = self.get_messages_version()
        with self._connect() as c:
            row = c.execute(
                "SELECT response_text, db_version FROM ai_cache WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
            if not row or row["db_version"] != current_version:
                return None
            return row["response_text"]

    def set_ai_cache(self, cache_key: str, response_text: str) -> None:
        if not response_text:
            return
        current_version = self.get_messages_version()
        now_ts = int(time.time())
        with self._connect() as c:
            c.execute(
                """
                INSERT INTO ai_cache (cache_key, db_version, response_text, created_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    db_version = excluded.db_version,
                    response_text = excluded.response_text,
                    created_at = excluded.created_at
                """,
                (cache_key, current_version, response_text, now_ts),
            )

    # ---------------- INIT ----------------

    def _init_db(self):
        with self._connect() as c:
            c.execute("""
            CREATE TABLE IF NOT EXISTS imports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                filename TEXT,
                imported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                message_count INTEGER
            )
            """)

            c.execute("""
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                import_id INTEGER,
                sent_at TEXT,
                sender TEXT,
                text TEXT,
                source_line INTEGER
            )
            """)

            c.execute("""
            CREATE TABLE IF NOT EXISTS memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                date TEXT NOT NULL,
                description TEXT,
                photo_filename TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
            """)

            c.execute("""
            CREATE TABLE IF NOT EXISTS users (
                username TEXT PRIMARY KEY,
                password_hash TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
            """)

            c.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                csrf_token TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
            """)

            c.execute("""
            CREATE TABLE IF NOT EXISTS ai_cache (
                cache_key TEXT PRIMARY KEY,
                db_version TEXT NOT NULL,
                response_text TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
            """)