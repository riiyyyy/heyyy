# Fakhri & Ciciiii's Memory Chamber

A private web application for importing a WhatsApp `.txt` chat export, storing messages in SQLite, and visualizing relationship dynamics.

## Features

- Upload WhatsApp chat exports without media.
- Parse common WhatsApp text formats, including multiline messages.
- Store imports and messages in `data/chat_memory.db`.
- Visualize yearly relationship recaps and texting chemistry trivia.
- Disagreement log and relationship growth diary.

## Run

```powershell
.\.venv\Scripts\python.exe web_app.py
```

Open:

```text
http://127.0.0.1:8000
```

If port 8000 is already in use:

```powershell
$env:PORT = "8001"
.\.venv\Scripts\python.exe web_app.py
```

## Enable AI Answers

Install the Google GenAI SDK:

```powershell
.\.venv\Scripts\pip.exe install -r requirements.txt
```

Set a Gemini API key before starting the app:

```powershell
$env:GEMINI_API_KEY = "your_api_key_here"
.\.venv\Scripts\python.exe web_app.py
```

Or create a local `.env` file:

```text
GEMINI_API_KEY=your_api_key_here
GEMINI_MODEL=gemini-3.5-flash
PORT=8001
```

Optional model override:

```powershell
$env:GEMINI_MODEL = "gemini-3.5-flash"
```

If `GEMINI_API_KEY` is not set, the app still works and returns memory-search results without a generated AI answer.

## WhatsApp Export

1. Open a WhatsApp chat.
2. Use **Export chat**.
3. Choose **without media**.
4. Upload the generated `.txt` file in the app.

## MVP Limit

The current retrieval step is keyword-based. The AI layer answers from retrieved messages only. A later upgrade can add embeddings for semantic search.
