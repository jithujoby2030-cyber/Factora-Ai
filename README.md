# FACTORA

**Verify before you believe or share.**

Factora is an evidence-first AI fact-checking web app built with Python (Flask), plain HTML/CSS/JavaScript, and the Gemini API (`google-genai`) with Google Search grounding. Instead of guessing from memory, it extracts key factual claims, checks live web search results, and returns a verdict with clickable source links.

---

## Project Structure

```text
Factora/
├── .gitignore                 # Excludes .env, venv/, __pycache__/, and *.pyc
├── README.md                  # Setup, run instructions, and API JSON format
├── backend/
│   ├── app.py                 # Flask API (/health, /verify) + Gemini Search grounding
│   ├── requirements.txt       # Python dependencies
│   └── .env.example           # Environment variable template
├── frontend/
│   ├── index.html             # Single-page UI (Hero, Problem, How it works, Verdicts, Demo)
│   ├── style.css              # Dark, responsive styling and verdict badge colors
│   └── script.js              # Calls POST /verify and renders claim cards
└── tests/
    ├── test_claims.csv        # 20 test claims (true, false, half-true, obscure/recent)
    └── run_eval.py            # Runs all 20 claims against /verify and prints a pass/fail table
```

---

## Setup Steps (Windows PowerShell)

### 1. Create a virtual environment and install packages
Open PowerShell inside the `Factora` folder and run:

```powershell
python -m venv venv
.\venv\Scripts\Activate.ps1
pip install -r backend\requirements.txt
```

*(If PowerShell blocks `Activate.ps1`, you can skip activation and call `.\venv\Scripts\python.exe` and `.\venv\Scripts\pip.exe` directly.)*

### 2. Add your Gemini API key
1. Copy `backend\.env.example` to `.env` in the project root (or `backend\.env`).
2. Replace `your_key_here` with your real Gemini API key:
   ```env
   GEMINI_API_KEY=your_actual_api_key
   ```
3. **Never commit `.env`** or paste your key into code. `.gitignore` already excludes `.env`.

---

## How to Run

### 1. Start the Backend (Terminal 1)
```powershell
.\venv\Scripts\python.exe backend\app.py
```
You should see:
```text
Factora backend running at http://127.0.0.1:5000 (model: gemini-3.8-flash)
```
*(If you need a different Gemini Flash model, update the `GEMINI_MODEL` constant at the top of `backend/app.py`.)*

### 2. Open the Frontend (Terminal 2)
```powershell
python -m http.server 8000 --directory frontend
```
Then open **http://127.0.0.1:8000** in your browser.
*(For deployment, update `API_URL` at the top of `frontend/script.js`.)*

### 3. Run the 20-Claim Evaluation Script (Optional)
With the backend running in Terminal 1, run this in Terminal 2:
```powershell
.\venv\Scripts\python.exe tests\run_eval.py
```
This sends all 20 claims from `tests/test_claims.csv` to `POST /verify` and prints a pass/fail table.

---

## API & JSON Format

### `GET /health`
Returns server status:
```json
{
  "status": "ok"
}
```

### `POST /verify`
Accepts a JSON body with a non-empty `"text"` string (maximum **3000 characters**):
```json
{
  "text": "The Eiffel Tower is located in Paris and was completed in 1889."
}
```

Returns up to 3 extracted claims, grounded search sources, and an overall verdict:
```json
{
  "claims": [
    {
      "claim": "The Eiffel Tower is located in Paris and was completed in 1889.",
      "verdict": "SUPPORTED",
      "explanation": "Search results confirm the Eiffel Tower stands on the Champ de Mars in Paris, France, and was completed in 1889 for the World's Fair.",
      "sources": [
        {
          "title": "Eiffel Tower - Wikipedia",
          "url": "https://..."
        }
      ]
    }
  ],
  "overall_verdict": "SUPPORTED"
}
```

### Verdict Values
- `SUPPORTED` — Reliable search sources confirm the claim.
- `PARTIALLY_SUPPORTED` — Part of the claim is accurate, while another part is wrong or misleading.
- `UNVERIFIED` — Evidence is missing, conflicting, or no grounded sources were found.
- `CONTRADICTED` — Credible search sources directly refute the claim.
