from dataclasses import dataclass


@dataclass(frozen=True)
class ChatMessage:
    sent_at: str
    sender: str
    text: str
    source_line: int
