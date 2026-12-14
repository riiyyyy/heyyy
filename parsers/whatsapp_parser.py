import re
from datetime import datetime
from models.chat_message import ChatMessage


class WhatsAppParser:
    MESSAGE_PATTERNS = (
        re.compile(
            r"^\[?(?P<date>\d{1,2}[/-]\d{1,2}[/-]\d{2,4}),?\s+"
            r"(?P<time>\d{1,2}[:.]\d{2}(?::\d{2})?\s?(?:AM|PM|am|pm)?)\]?\s+-\s+(?P<body>.*)$"
        ),
    )

    SYSTEM_PREFIXES = (
        "Messages and calls are end-to-end encrypted",
        "Pesan dan panggilan terenkripsi secara end-to-end",
    )

    def parse(self, content):
        messages = []
        current = None

        for line_number, raw_line in enumerate(content.splitlines(), start=1):
            line = raw_line.strip("\ufeff")
            parsed = self._parse_message_header(line)

            if parsed:
                if current:
                    messages.append(self._build(current))
                current = parsed | {"source_line": line_number}
                continue

            if current and line:
                current["text"] += "\n" + line

        if current:
            messages.append(self._build(current))

        return [
            m for m in messages
            if m.text and not self._is_system(m)
        ]

    def _parse_message_header(self, line):
        for pattern in self.MESSAGE_PATTERNS:
            match = pattern.match(line)
            if not match:
                continue

            body = match.group("body")
            if ": " not in body:
                return None

            sender, text = body.split(": ", 1)

            return {
                "sent_at": self._normalize(match.group("date"), match.group("time")),
                "sender": sender.strip(),
                "text": text.strip(),
            }

        return None

    def _normalize(self, d, t):
        value = f"{d.replace('-', '/')} {t.replace('.', ':').upper()}"
        return value

    def _build(self, data):
        return ChatMessage(**data)

    def _is_system(self, msg):
        return any(msg.text.startswith(p) for p in self.SYSTEM_PREFIXES)