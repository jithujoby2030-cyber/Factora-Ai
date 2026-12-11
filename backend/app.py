import json
import os
import re
import time
from pathlib import Path

import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, request
from flask_cors import CORS

# Default Groq model with built-in web search (override via GROQ_MODEL in .env)
DEFAULT_GROQ_MODEL = "groq/compound"
GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions"
GROQ_TIMEOUT_SECONDS = 45
BROWSER_SEARCH_MODELS = {"openai/gpt-oss-120b", "openai/gpt-oss-20b"}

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
Given user text, extract up to 3 key factual claims and verify each one using ONLY evidence from live web search results.

Rules:
1. Always run web search before judging any claim.
2. Extract 1 to 3 concise, checkable factual claims from the input text.
3. Judge each claim using ONLY evidence found via web search. Never invent facts, sources, or URLs.
4. Allowed verdicts:
   - SUPPORTED: Clear, reliable search evidence confirms the claim.
   - PARTIALLY_SUPPORTED: Some parts are confirmed, while other parts are inaccurate, exaggerated, or missing context.
   - CONTRADICTED: Reliable search evidence directly refutes the claim.
   - UNVERIFIED: Evidence is missing, too thin, or conflicting. Never guess; use UNVERIFIED when unsure.
5. Write a 2-3 sentence plain-English explanation for each claim.
6. Also choose an overall_verdict from the same 4 values summarizing the claims overall.
7. After web search finishes, write your final answer as plain text containing ONLY a single raw JSON object (never call a tool named "json", no markdown fences, no extra commentary) in this exact shape:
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


def _get_groq_model() -> str:
    model = (os.getenv("GROQ_MODEL") or "").strip()
    return model or DEFAULT_GROQ_MODEL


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


def _extract_message_text(message: dict) -> str:
    """Extract text content from a Groq choice message."""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "\n".join(parts)
    return ""


def _dedupe_sources(sources: list[dict]) -> list[dict]:
    deduped = []
    seen = set()
    for src in sources:
        url = src.get("url", "")
        if url and url not in seen:
            seen.add(url)
            deduped.append(src)
    return deduped


def _extract_groq_sources(response_data: dict, raw_text: str) -> tuple[list[dict], list[dict]]:
    """Extract real titles/URLs from Groq executed_tools search_results or annotations."""
    choices = response_data.get("choices") or []
    message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}

    all_sources: list[dict] = []
    support_entries: list[dict] = []

    # Primary source: Groq compound / browser_search executed_tools
    for tool in message.get("executed_tools") or []:
        if not isinstance(tool, dict):
            continue
        search_results = tool.get("search_results")
        result_items: list = []
        if isinstance(search_results, dict):
            result_items = search_results.get("results") or []
        elif isinstance(search_results, list):
            result_items = search_results

        for item in result_items:
            if not isinstance(item, dict):
                continue
            url = (item.get("url") or "").strip()
            title = (item.get("title") or "").strip()
            if not url:
                continue
            source = {"title": title or url, "url": url}
            all_sources.append(source)

            snippet = (item.get("content") or item.get("snippet") or "").strip()
            if snippet:
                support_entries.append({"source": source, "snippet": snippet})

    # Fallback: OpenAI-style url_citation annotations if present
    for ann in message.get("annotations") or []:
        if not isinstance(ann, dict) or ann.get("type") not in (None, "url_citation"):
            continue
        cite = ann.get("url_citation") if isinstance(ann.get("url_citation"), dict) else ann
        url = (cite.get("url") or "").strip()
        title = (cite.get("title") or "").strip()
        if not url:
            continue
        source = {"title": title or url, "url": url}
        all_sources.append(source)

        snippet = (cite.get("content") or "").strip()
        start_idx = cite.get("start_index")
        end_idx = cite.get("end_index")
        if (
            not snippet
            and isinstance(start_idx, int)
            and isinstance(end_idx, int)
            and 0 <= start_idx < end_idx <= len(raw_text)
        ):
            snippet = raw_text[start_idx:end_idx].strip()

        if snippet or (isinstance(start_idx, int) and isinstance(end_idx, int)):
            support_entries.append(
                {
                    "source": source,
                    "snippet": snippet,
                    "start_index": start_idx,
                    "end_index": end_idx,
                }
            )

    return _dedupe_sources(all_sources), support_entries


def _match_sources_to_claims(
    claims: list[dict],
    all_sources: list[dict],
    support_entries: list[dict],
    raw_text: str,
) -> list[list[dict]]:
    """
    Attach grounded sources per claim using citation spans/snippets when possible,
    falling back to the full grounded source list if citations do not align with JSON.
    """
    if not all_sources:
        return [[] for _ in claims]

    matched_per_claim: list[list[dict]] = [[] for _ in claims]
    any_matched = False

    if support_entries:
        for idx, item in enumerate(claims):
            claim_text = item.get("claim", "")
            explanation = item.get("explanation", "")
            haystack = f"{claim_text} {explanation}".lower()

            span_start = raw_text.find(claim_text) if claim_text else -1
            span_end = (
                raw_text.find(explanation, span_start) + len(explanation)
                if span_start != -1 and explanation and raw_text.find(explanation, span_start) != -1
                else (span_start + len(claim_text) if span_start != -1 else -1)
            )

            claim_sources = []
            for entry in support_entries:
                start_idx = entry.get("start_index")
                end_idx = entry.get("end_index")
                snippet = (entry.get("snippet") or "").strip(' "{}[],:"\'\n\t').lower()

                span_overlaps = (
                    span_start != -1
                    and isinstance(start_idx, int)
                    and isinstance(end_idx, int)
                    and start_idx <= span_end
                    and end_idx >= span_start
                )
                snippet_matches = len(snippet) >= 12 and snippet in haystack

                if span_overlaps or snippet_matches:
                    claim_sources.append(entry["source"])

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


def _is_rate_limit_error(status_code: int | None, message: str) -> bool:
    if status_code == 429:
        return True
    msg = message.lower()
    return "429" in msg or "rate limit" in msg or "rate_limit" in msg or "quota" in msg


def _is_tool_validation_error(message: str) -> bool:
    msg = message.lower()
    return "tool call validation failed" in msg or "tool_use_failed" in msg or "not in request.tools" in msg


class GroqAPIError(Exception):
    """Error returned by Groq with optional HTTP status code."""

    def __init__(self, message: str, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


def _call_groq_with_search(api_key: str, user_text: str) -> tuple[dict, str]:
    model = _get_groq_model()
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Connection": "close",
    }
    payload: dict = {
        "model": model,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": f"Fact-check the following text using web search, then write the final verdict as a plain-text JSON object:\n\n{user_text}",
            },
        ],
        "temperature": 0.1,
    }
    if model in BROWSER_SEARCH_MODELS:
        payload["tools"] = [{"type": "browser_search"}]

    resp = requests.post(
        GROQ_API_URL,
        headers=headers,
        json=payload,
        timeout=GROQ_TIMEOUT_SECONDS,
    )

    try:
        data = resp.json()
    except ValueError as exc:
        raise GroqAPIError(
            f"Unexpected non-JSON response (HTTP {resp.status_code}).",
            status_code=resp.status_code,
        ) from exc

    if not resp.ok or "error" in data:
        err_obj = data.get("error") if isinstance(data, dict) else None
        err_msg = (
            err_obj.get("message")
            if isinstance(err_obj, dict) and err_obj.get("message")
            else f"HTTP {resp.status_code}"
        )
        raise GroqAPIError(str(err_msg), status_code=resp.status_code)

    choices = data.get("choices") or []
    message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}
    raw_text = _extract_message_text(message)
    return data, raw_text


@app.route("/api/health", methods=["GET"])
@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok"}), 200


@app.route("/api/verify", methods=["POST"])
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

    api_key = (os.getenv("GROQ_API_KEY") or "").strip()
    if not api_key or api_key in ("your_key_here", "your_groq_key_here"):
        return jsonify(
            {"error": "Server configuration error: GROQ_API_KEY is not set in .env."}
        ), 500

    parsed = None
    last_response_data = None
    last_raw_text = ""

    # Try once, and retry on transient connection error, tool-call validation hiccup, or invalid JSON
    max_attempts = 3
    for attempt in range(max_attempts):
        try:
            last_response_data, last_raw_text = _call_groq_with_search(api_key, text)
        except GroqAPIError as exc:
            if _is_rate_limit_error(exc.status_code, str(exc)):
                return jsonify({"error": "Too many requests. Please wait a minute and try again."}), 429
            if _is_tool_validation_error(str(exc)) and attempt < max_attempts - 1:
                time.sleep(0.4)
                continue
            return jsonify({"error": f"AI service error: {exc}"}), 502
        except requests.RequestException as exc:
            if attempt < max_attempts - 1:
                time.sleep(0.5)
                continue
            return jsonify({"error": f"Unable to reach Groq verification service: {exc}"}), 502

        parsed = _parse_model_json(last_raw_text)
        if parsed is not None:
            break

    if parsed is None or last_response_data is None:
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

    all_sources, support_entries = _extract_groq_sources(last_response_data, last_raw_text)
    claim_sources_list = _match_sources_to_claims(
        normalized_claims, all_sources, support_entries, last_raw_text
    )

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
    print(f"Factora backend running at http://{host}:{port} (model: {_get_groq_model()})")
    app.run(host=host, port=port, debug=False)
