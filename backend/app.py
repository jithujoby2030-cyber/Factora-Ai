import json
import os
import re
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, jsonify, request
from flask_cors import CORS
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

# Change this single constant if you need a different Gemini Flash model
GEMINI_MODEL = "gemini-3.8-flash"

MAX_TEXT_LENGTH = 3000
MAX_CLAIMS = 3
VALID_VERDICTS = {
    "SUPPORTED",
    "PARTIALLY_SUPPORTED",
    "UNVERIFIED",
    "CONTRADICTED",
}

# Load .env from project root or backend/ without ever printing the key
BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR.parent / ".env")
load_dotenv(BASE_DIR / ".env")

app = Flask(__name__)
CORS(app)

SYSTEM_PROMPT = """You are Factora, an evidence-first fact-checking assistant.
Given user text, extract up to 3 key factual claims and verify each one using ONLY evidence from Google Search results.

Rules:
1. Extract 1 to 3 concise, checkable factual claims from the input text.
2. Judge each claim using ONLY evidence found via Google Search. Never invent facts, sources, or URLs.
3. Allowed verdicts:
   - SUPPORTED: Clear, reliable search evidence confirms the claim.
   - PARTIALLY_SUPPORTED: Some parts are confirmed, while other parts are inaccurate, exaggerated, or missing context.
   - CONTRADICTED: Reliable search evidence directly refutes the claim.
   - UNVERIFIED: Evidence is missing, too thin, or conflicting. Never guess; use UNVERIFIED when unsure.
4. Write a 2-3 sentence plain-English explanation for each claim.
5. Also choose an overall_verdict from the same 4 values summarizing the claims overall.
6. Reply with ONLY valid JSON (no markdown, no extra commentary) in this exact shape:
{
  "claims": [
    {
      "claim": "string",
      "verdict": "SUPPORTED",
      "explanation": "2-3 sentence plain-English explanation."
    }
  ],
  "overall_verdict": "SUPPORTED"
}"""


def _strip_json_fences(raw_text: str) -> str:
    """Remove ```json ... ``` fences and isolate the JSON object if extra text exists."""
    cleaned = raw_text.strip()
    fence_match = re.search(r"```(?:json)?\s*(.*?)\s*```", cleaned, re.DOTALL | re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()

    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end != -1 and end > start:
        cleaned = cleaned[start : end + 1]
    return cleaned


def _parse_model_json(raw_text: str) -> dict | None:
    """Safely parse JSON returned by the model, returning None if invalid."""
    if not raw_text:
        return None
    try:
        data = json.loads(_strip_json_fences(raw_text))
    except json.JSONDecodeError:
        return None

    if not isinstance(data, dict) or not isinstance(data.get("claims"), list):
        return None
    return data


def _extract_grounding_sources(response) -> tuple[list[dict], list[dict]]:
    """Extract real titles/URLs from Gemini's grounding_metadata (never invented)."""
    candidates = getattr(response, "candidates", None) or []
    if not candidates:
        return [], []

    metadata = getattr(candidates[0], "grounding_metadata", None)
    if not metadata:
        return [], []

    chunks = getattr(metadata, "grounding_chunks", None) or []
    indexed_sources: list[dict | None] = []
    unique_sources: list[dict] = []
    seen_urls: set[str] = set()

    for chunk in chunks:
        web = getattr(chunk, "web", None)
        url = (getattr(web, "uri", None) or "").strip() if web else ""
        title = (getattr(web, "title", None) or "").strip() if web else ""
        if url:
            source = {"title": title or url, "url": url}
            indexed_sources.append(source)
            if url not in seen_urls:
                seen_urls.add(url)
                unique_sources.append(source)
        else:
            indexed_sources.append(None)

    supports = getattr(metadata, "grounding_supports", None) or []
    support_entries = []
    for support in supports:
        segment = getattr(support, "segment", None)
        seg_text = (getattr(segment, "text", None) or "").strip() if segment else ""
        indices = getattr(support, "grounding_chunk_indices", None) or []
        if seg_text and indices:
            support_entries.append({"text": seg_text, "indices": indices})

    return indexed_sources, support_entries


def _dedupe_sources(sources: list[dict]) -> list[dict]:
    deduped = []
    seen = set()
    for src in sources:
        url = src.get("url", "")
        if url and url not in seen:
            seen.add(url)
            deduped.append(src)
    return deduped


def _match_sources_to_claims(
    claims: list[dict],
    indexed_sources: list[dict | None],
    support_entries: list[dict],
) -> list[list[dict]]:
    """
    Attach grounded sources per claim using grounding_supports when possible,
    falling back to the full grounded source list if supports do not align with JSON.
    """
    all_sources = _dedupe_sources([s for s in indexed_sources if s is not None])
    if not all_sources:
        return [[] for _ in claims]

    matched_per_claim: list[list[dict]] = [[] for _ in claims]
    any_matched = False

    if support_entries:
        for idx, item in enumerate(claims):
            haystack = f"{item.get('claim', '')} {item.get('explanation', '')}".lower()
            claim_sources = []
            for entry in support_entries:
                # Strip JSON punctuation around the support snippet before checking overlap
                snippet = entry["text"].strip(' "{}[],:"\'\n\t').lower()
                if len(snippet) >= 12 and snippet in haystack:
                    for chunk_idx in entry["indices"]:
                        if 0 <= chunk_idx < len(indexed_sources) and indexed_sources[chunk_idx]:
                            claim_sources.append(indexed_sources[chunk_idx])
            deduped = _dedupe_sources(claim_sources)
            if deduped:
                any_matched = True
            matched_per_claim[idx] = deduped

    if any_matched:
        return matched_per_claim

    # Fallback: attach the full grounded source list to each claim
    return [list(all_sources) for _ in claims]


def _derive_overall_verdict(claims: list[dict], model_overall: str) -> str:
    verdicts = [c["verdict"] for c in claims]
    if not verdicts or all(v == "UNVERIFIED" for v in verdicts):
        return "UNVERIFIED"
    if model_overall in VALID_VERDICTS:
        return model_overall
    if "CONTRADICTED" in verdicts and "SUPPORTED" in verdicts:
        return "PARTIALLY_SUPPORTED"
    if all(v == "SUPPORTED" for v in verdicts):
        return "SUPPORTED"
    if all(v == "CONTRADICTED" for v in verdicts):
        return "CONTRADICTED"
    if "PARTIALLY_SUPPORTED" in verdicts:
        return "PARTIALLY_SUPPORTED"
    return "UNVERIFIED"


def _is_rate_limit_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code == 429:
        return True
    msg = str(exc).lower()
    return "429" in msg or "resource_exhausted" in msg or "quota" in msg or "rate limit" in msg


def _call_gemini_with_search(client: genai.Client, user_text: str):
    config = types.GenerateContentConfig(
        system_instruction=SYSTEM_PROMPT,
        tools=[types.Tool(google_search=types.GoogleSearch())],
        temperature=0.1,
    )
    prompt = f"Fact-check the following text and respond with JSON only:\n\n{user_text}"
    return client.models.generate_content(
        model=GEMINI_MODEL,
        contents=prompt,
        config=config,
    )


@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok"}), 200


@app.route("/verify", methods=["POST"])
def verify():
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("text"), str):
        return jsonify({"error": 'Invalid request. Send JSON with a "text" field.'}), 400

    text = body["text"].strip()
    if not text:
        return jsonify({"error": "Please enter a claim or short article to verify."}), 400

    if len(text) > MAX_TEXT_LENGTH:
        return jsonify(
            {"error": f"Input is too long ({len(text)} chars). Maximum is {MAX_TEXT_LENGTH} characters."}
        ), 400

    api_key = (os.getenv("GEMINI_API_KEY") or "").strip()
    if not api_key or api_key == "your_key_here":
        return jsonify({"error": "Server configuration error: GEMINI_API_KEY is not set in .env."}), 500

    client = genai.Client(api_key=api_key)

    parsed = None
    last_response = None
    # Try once, and retry once if the model returns invalid JSON
    for _ in range(2):
        try:
            last_response = _call_gemini_with_search(client, text)
        except genai_errors.APIError as exc:
            if _is_rate_limit_error(exc):
                return jsonify({"error": "Too many requests. Please wait a minute and try again."}), 429
            return jsonify({"error": f"AI service error: {getattr(exc, 'message', str(exc))}"}), 502
        except Exception as exc:
            if _is_rate_limit_error(exc):
                return jsonify({"error": "Too many requests. Please wait a minute and try again."}), 429
            return jsonify({"error": f"Unable to reach the verification service: {exc}"}), 502

        parsed = _parse_model_json(getattr(last_response, "text", "") or "")
        if parsed is not None:
            break

    if parsed is None or last_response is None:
        return jsonify(
            {"error": "The AI returned an unexpected response format. Please try again."}
        ), 502

    raw_claims = parsed.get("claims", [])[:MAX_CLAIMS]
    normalized_claims = []
    for item in raw_claims:
        if not isinstance(item, dict):
            continue
        claim_text = str(item.get("claim", "")).strip()
        explanation = str(item.get("explanation", "")).strip()
        verdict = str(item.get("verdict", "UNVERIFIED")).strip().upper()
        if verdict not in VALID_VERDICTS:
            verdict = "UNVERIFIED"
        if claim_text:
            normalized_claims.append(
                {
                    "claim": claim_text,
                    "verdict": verdict,
                    "explanation": explanation or "No explanation provided.",
                    "sources": [],
                }
            )

    if not normalized_claims:
        return jsonify(
            {"error": "No checkable factual claims were found in that text. Try a clearer statement."}
        ), 400

    indexed_sources, support_entries = _extract_grounding_sources(last_response)
    claim_sources_list = _match_sources_to_claims(normalized_claims, indexed_sources, support_entries)

    for claim_obj, sources in zip(normalized_claims, claim_sources_list):
        claim_obj["sources"] = sources
        # Force UNVERIFIED whenever no grounded sources back up the claim
        if not sources:
            claim_obj["verdict"] = "UNVERIFIED"

    model_overall = str(parsed.get("overall_verdict", "")).strip().upper()
    overall_verdict = _derive_overall_verdict(normalized_claims, model_overall)

    return jsonify({"claims": normalized_claims, "overall_verdict": overall_verdict}), 200


if __name__ == "__main__":
    host = "127.0.0.1"
    port = 5000
    print(f"Factora backend running at http://{host}:{port} (model: {GEMINI_MODEL})")
    app.run(host=host, port=port, debug=False)
