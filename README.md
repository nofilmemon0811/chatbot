# Recall: a Gemini chatbot with memory

Flask + Google Gemini. Streams replies as they're written, renders Markdown and code blocks, and has light and dark themes.

## How the memory works

- **Conversations** are saved in your browser, so they survive refreshes and restarts. The whole conversation is sent to Gemini on every message, so it always has context.
- **Memory notes** are short facts (open the *Memory* button). They're added to every conversation. Type `Remember that I use Flask` in any chat to save one.
- Everything is stored per browser. Nobody else who visits your deployed site can see your chats.

## Run it on your computer (Python 3.11+)

Windows:

```bat
py -3.11 -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
copy .env.example .env
```

macOS / Linux:

```bash
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Open `.env`, paste your key into `GEMINI_API_KEY`, then:

```bash
python app.py
```

Visit http://127.0.0.1:5000. The bottom-left of the sidebar shows the model in use.

## Deploy to Vercel

Vercel offers Python 3.12, 3.13 and 3.14 (not 3.11), so it runs 3.12. The code works on both.

1. Push this folder to GitHub (the `.env` file is git-ignored, so your key stays out), or install the CLI with `npm i -g vercel`.
2. At vercel.com choose **Add New, then Project**, and import the repo. No build settings are needed.
3. Under **Settings, then Environment Variables**, add:
   - `GEMINI_API_KEY`: your key (required)
   - `ACCESS_CODE`: any passphrase (recommended: without it, anyone with your URL can spend your Gemini quota)
   - `GEMINI_MODEL`: optional
4. Deploy. With the CLI instead: run `vercel` in this folder, then `vercel --prod`, and add the variables first with `vercel env add GEMINI_API_KEY`.

Environment variables only apply to new deployments, so redeploy after changing them.

## Models

Leave `GEMINI_MODEL` empty to use `gemini-2.5-flash`. If a model isn't available for your key, the app lists the models your key can use and switches to a working Flash model by itself. Open `/api/models` to see that list.

## Files

- `app.py`: Flask server (`/api/chat` streams the reply, `/api/health`, `/api/models`)
- `public/`: the interface (`index.html`, `css/style.css`, `js/app.js`). Vercel serves this folder from its CDN.
- `vercel.json`, `pyproject.toml`: Vercel settings
