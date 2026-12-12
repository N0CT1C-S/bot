# SIGMA BOT

Hybrid WhatsApp automation bot built with **Node.js** (`@whiskeysockets/baileys`) and **Python** (`FastAPI` / `uvicorn`), featuring multi-provider AI fallback (Gemini, OpenRouter, Groq), sound stickers, media downloaders, QR tools, document converters, and XP/streak leaderboards.

## Structure
- `node/` — Baileys WhatsApp client, command router, quiz/leveling engine, and media card generators
- `python/` — FastAPI microservice & media/AI processing workers

## Setup
1. Copy `.env.example` to `.env` and fill in your credentials.
2. Install dependencies in `node/` (`npm install`) and `python/` (`pip install -r requirements.txt`).
3. Run the Python API service and start the Node.js bot.
