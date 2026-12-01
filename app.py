"""Recall - a Gemini chatbot with memory.

The server is stateless so it runs the same locally and on Vercel:
  * Conversations and memory notes are stored in the visitor's own browser
    (localStorage), so chats stay private to each person and survive refreshes.
  * On every message the browser sends the conversation so far plus the saved
    notes, and this server streams Gemini's reply back.
"""

import hmac
import json
import logging
import os
import re
from datetime import datetime
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, redirect, request, send_from_directory, stream_with_context

from google import genai
from google.genai import types

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
load_dotenv(BASE_DIR / ".env")

APP_NAME = "Recall"
API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
MODEL = os.getenv("GEMINI_MODEL", "").strip() or "gemini-2.5-flash"
ACCESS_CODE = os.getenv("ACCESS_CODE", "").strip()  # optional: protects a public deployment
ON_VERCEL = bool(os.getenv("VERCEL"))

MAX_HISTORY_MESSAGES = int(os.getenv("MAX_HISTORY_MESSAGES", "60"))
MAX_HISTORY_CHARS = int(os.getenv("MAX_HISTORY_CHARS", "120000"))
MAX_NOTES = 50
MAX_NOTE_CHARS = 300
MAX_MESSAGE_CHARS = 30000

SYSTEM_INSTRUCTION = """You are {app}, a helpful, professional AI assistant.
Give accurate, clear, useful answers. Be concise unless the user asks for depth.
Use Markdown when it helps readability (lists, tables, headings, code blocks).
For programming questions, provide clean, well-explained code in fenced code blocks with a language tag.
You can see the earlier messages of this conversation: use them, and never claim you cannot remember something that is above.
If the user asks for something unsafe or illegal, decline that part safely and offer a helpful alternative.
Today's date is {today}."""

# static_folder=None: on Vercel the CDN serves public/ directly, so Flask doesn't need to.
app = Flask(__name__, static_folder=None)
logging.basicConfig(level=logging.INFO)

client = genai.Client(api_key=API_KEY) if API_KEY else None
_active_model = MODEL  # replaced if the configured model doesn't exist for this key


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

def sse(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def authorized() -> bool:
    if not ACCESS_CODE:
        return True
    supplied = request.headers.get("X-Access-Code", "")
    return hmac.compare_digest(supplied.encode("utf-8"), ACCESS_CODE.encode("utf-8"))


def denied():
    return jsonify({"error": "Enter the access code to use this chatbot.", "code": "access"}), 401


def error_status(exc: Exception):
    code = getattr(exc, "code", None)
    return code if isinstance(code, int) else None


def friendly_error(exc: Exception) -> str:
    """Turn an SDK exception into a message that says how to fix it."""
    text = str(exc)
    low = text.lower()
    status = error_status(exc)
    if "api key not valid" in low or "api_key_invalid" in low or status in (401, 403):
        return ("Google rejected the API key. Check GEMINI_API_KEY and make sure the key "
                "is active in Google AI Studio.")
    if status == 404 or ("not found" in low and "model" in low):
        return (f"The model '{_active_model}' isn't available for your API key. "
                "Set GEMINI_MODEL to a model ID shown in Google AI Studio.")
    if status == 429 or "quota" in low or "resource_exhausted" in low:
        return ("You've hit the Gemini rate limit or quota. Wait a minute and try again, "
                "or check your plan in Google AI Studio.")
    if status in (500, 502, 503, 504):
        return "Gemini is temporarily unavailable. Try again in a moment."
    if "timed out" in low or "connection" in low or "network" in low:
        return "Couldn't reach Google. Check your internet connection and try again."
    return f"Gemini returned an error: {text[:300]}"


def is_model_missing(exc: Exception) -> bool:
    low = str(exc).lower()
    return error_status(exc) == 404 or ("not found" in low and "model" in low)


def pick_fallback_model():
    """Ask the API which models this key can use and pick the best Flash model."""
    if client is None:
        return None
    skip = ("image", "tts", "live", "embedding", "audio", "robotics",
            "computer", "exp", "vision", "aqa", "learnlm", "gemma")
    best, best_key = None, None
    try:
        for m in client.models.list():
            name = (m.name or "").removeprefix("models/")
            actions = getattr(m, "supported_actions", None) or []
            if "generateContent" not in actions or not name.startswith("gemini"):
                continue
            if any(word in name for word in skip):
                continue
            version = re.search(r"gemini-(\d+(?:\.\d+)?)", name)
            key = (
                "preview" not in name,
                "flash" in name and "lite" not in name,
                float(version.group(1)) if version else 0.0,
            )
            if best_key is None or key > best_key:
                best, best_key = name, key
    except Exception:
        app.logger.exception("Could not list Gemini models")
    return best


def build_system(notes) -> str:
    system = SYSTEM_INSTRUCTION.format(app=APP_NAME, today=datetime.now().strftime("%A, %d %B %Y"))
    clean = []
    for note in (notes if isinstance(notes, list) else [])[:MAX_NOTES]:
        if isinstance(note, str) and note.strip():
            clean.append(re.sub(r"\s+", " ", note).strip()[:MAX_NOTE_CHARS])
    if clean:
        listed = "\n".join(f"- {n}" for n in clean)
        system += ("\n\nThings the user has asked you to remember "
                   "(use them naturally when relevant, don't recite them):\n" + listed)
    return system


def build_contents(raw):
    """Validate the conversation the browser sent and turn it into Gemini contents."""
    items = []
    for m in (raw if isinstance(raw, list) else [])[-MAX_HISTORY_MESSAGES:]:
        if not isinstance(m, dict):
            continue
        role, text = m.get("role"), m.get("content")
        if role in ("user", "model") and isinstance(text, str) and text.strip():
            items.append((role, text[:MAX_MESSAGE_CHARS]))

    # Drop the oldest turns first if the conversation is very long.
    while len(items) > 1 and sum(len(c) for _, c in items) > MAX_HISTORY_CHARS:
        items.pop(0)
    # A conversation sent to Gemini must begin with a user turn.
    while items and items[0][0] != "user":
        items.pop(0)

    # Merge consecutive turns from the same role (happens after a failed reply).
    merged = []
    for role, content in items:
        if merged and merged[-1][0] == role:
            merged[-1][1] += "\n\n" + content
        else:
            merged.append([role, content])

    if not merged or merged[-1][0] != "user":
        return None
    return [types.Content(role=r, parts=[types.Part.from_text(text=t)]) for r, t in merged]


# --------------------------------------------------------------------------
# Pages
# --------------------------------------------------------------------------

@app.get("/")
def home():
    try:
        return send_from_directory(PUBLIC_DIR, "index.html")
    except Exception:
        return redirect("/index.html")  # on Vercel the CDN serves public/index.html


if not ON_VERCEL:
    @app.get("/<path:filename>")
    def local_static(filename):
        """Locally Flask serves public/; on Vercel the CDN does."""
        return send_from_directory(PUBLIC_DIR, filename)


@app.get("/api/health")
def health():
    return jsonify({
        "status": "ok",
        "configured": client is not None,
        "model": _active_model,
        "locked": bool(ACCESS_CODE),
    })


@app.get("/api/models")
def list_models():
    """Diagnostics: which models can this API key use?"""
    if not authorized():
        return denied()
    if client is None:
        return jsonify({"error": "GEMINI_API_KEY is not set."}), 503
    try:
        names = [
            (m.name or "").removeprefix("models/")
            for m in client.models.list()
            if "generateContent" in (getattr(m, "supported_actions", None) or [])
        ]
        return jsonify({"models": sorted(names), "current": _active_model})
    except Exception as exc:
        return jsonify({"error": friendly_error(exc)}), 502


# --------------------------------------------------------------------------
# Chat (streamed with server-sent events)
# --------------------------------------------------------------------------

@app.post("/api/chat")
def chat():
    global _active_model

    if not authorized():
        return denied()
    if client is None:
        return jsonify({"error": "No API key found. Set GEMINI_API_KEY and restart (or redeploy)."}), 503

    data = request.get_json(silent=True) or {}
    contents = build_contents(data.get("messages"))
    if contents is None:
        return jsonify({"error": "Type a message first."}), 400
    system = build_system(data.get("notes"))

    @stream_with_context
    def generate():
        global _active_model
        got_text = False
        tried_fallback = False
        try:
            config = types.GenerateContentConfig(system_instruction=system, temperature=0.7)
            while True:
                try:
                    for chunk in client.models.generate_content_stream(
                            model=_active_model, contents=contents, config=config):
                        text = chunk.text
                        if text:
                            got_text = True
                            yield sse({"type": "delta", "text": text})
                    break
                except Exception as exc:
                    if not got_text and not tried_fallback and is_model_missing(exc):
                        tried_fallback = True
                        fallback = pick_fallback_model()
                        if fallback and fallback != _active_model:
                            app.logger.warning("Model %s not found; switching to %s", _active_model, fallback)
                            _active_model = fallback
                            yield sse({"type": "model", "model": fallback})
                            continue
                    raise
            if got_text:
                yield sse({"type": "done"})
            else:
                yield sse({"type": "error", "message":
                           "Gemini returned an empty reply, which usually means a safety filter "
                           "blocked it. Try rephrasing your message."})
        except Exception as exc:
            app.logger.exception("Gemini request failed")
            yield sse({"type": "error", "message": friendly_error(exc)})

    return Response(
        generate(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


if __name__ == "__main__":
    if client is None:
        print("\n  No GEMINI_API_KEY found. The app will open, but chat is disabled.\n"
              "  Copy .env.example to .env, add your key, then restart.\n")
    app.run(debug=os.getenv("FLASK_DEBUG", "0") == "1", host="127.0.0.1",
            port=int(os.getenv("PORT", "5000")), threaded=True)
