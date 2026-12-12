import json
import os
import re
import time
from pathlib import Path

import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, request
from flask_cors import CORS

# Default provider/model chains (override via .env or Vercel Environment Variables)
GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions"
OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions"
GEMINI_API_URL_TEMPLATE = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

DEFAULT_GROQ_MODELS = [
    "groq/compound-mini",
    "groq/compound",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
]
DEFAULT_OPENROUTER_MODELS = [
    "openai/gpt-oss-20b:free",
    "meta-llama/llama-3.3-70b-instruct:free",
    "google/gemma-3-27b-it:free",
    "openrouter/free",
]
DEFAULT_GEMINI_MODELS = [
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
]

DEFAULT_PROVIDER_ORDER = ["groq", "openrouter", "gemini"]
PROVIDER_TIMEOUT_SECONDS = 45
COOLDOWN_SECONDS = 60
BROWSER_SEARCH_MODELS = {"openai/gpt-oss-120b", "openai/gpt-oss-20b"}
PLACEHOLDER_KEYS = {"", "your_key_here", "your_groq_key_here", "your_openrouter_key_here", "your_gemini_key_here"}

# In-memory cooldown for rate-limited or depleted (provider, key_idx, model) routes
_ROUTE_COOLDOWNS: dict[tuple[str, int, str], float] = {}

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


def _parse_csv_env(name: str) -> list[str]:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return []
    return [item.strip() for item in raw.split(",") if item.strip()]


def _get_provider_keys(single_env: str, multi_env: str) -> list[str]:
    keys: list[str] = []
    for k in _parse_csv_env(multi_env) + _parse_csv_env(single_env):
        if k not in PLACEHOLDER_KEYS and k not in keys:
            keys.append(k)
    return keys


def _get_provider_models(single_env: str, multi_env: str, defaults: list[str]) -> list[str]:
    configured = _parse_csv_env(multi_env)
    single = (os.getenv(single_env) or "").strip()
    models: list[str] = []
    if single:
        models.append(single)
    for m in configured or defaults:
        if m and m not in models:
            models.append(m)
    return models


def _get_provider_order() -> list[str]:
    custom = [p.lower() for p in _parse_csv_env("PROVIDER_ORDER")]
    order: list[str] = []
    for p in custom + DEFAULT_PROVIDER_ORDER:
        if p in ("groq", "openrouter", "gemini") and p not in order:
            order.append(p)
    return order


def _build_route_candidates() -> list[tuple[str, int, str, str]]:
    """Return ordered list of (provider, key_index, api_key, model) candidates."""
    provider_specs = {
        "groq": (
            _get_provider_keys("GROQ_API_KEY", "GROQ_API_KEYS"),
            _get_provider_models("GROQ_MODEL", "GROQ_MODELS", DEFAULT_GROQ_MODELS),
        ),
        "openrouter": (
            _get_provider_keys("OPENROUTER_API_KEY", "OPENROUTER_API_KEYS"),
            _get_provider_models("OPENROUTER_MODEL", "OPENROUTER_MODELS", DEFAULT_OPENROUTER_MODELS),
        ),
        "gemini": (
            _get_provider_keys("GEMINI_API_KEY", "GEMINI_API_KEYS"),
            _get_provider_models("GEMINI_MODEL", "GEMINI_MODELS", DEFAULT_GEMINI_MODELS),
        ),
    }

    candidates: list[tuple[str, int, str, str]] = []
    for provider in _get_provider_order():
        keys, models = provider_specs[provider]
        if not keys:
            continue
        for model in models:
            for key_idx, key in enumerate(keys):
                candidates.append((provider, key_idx, key, model))
    return candidates


def _get_configured_summary() -> dict:
    summary: dict[str, list[str]] = {}
    for provider, _, _, model in _build_route_candidates():
        models = summary.setdefault(provider, [])
        if model not in models:
            models.append(model)
    return summary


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

    # Gemini Google Search grounding chunks (candidates[0].groundingMetadata.groundingChunks)
    for cand in response_data.get("candidates") or []:
        if not isinstance(cand, dict):
            continue
        meta = cand.get("groundingMetadata") or {}
        if not isinstance(meta, dict):
            continue
        chunks = meta.get("groundingChunks") or []
        chunk_sources: list[dict | None] = []
        for chunk in chunks:
            web = chunk.get("web") if isinstance(chunk, dict) else None
            if not isinstance(web, dict):
                chunk_sources.append(None)
                continue
            url = (web.get("uri") or "").strip()
            title = (web.get("title") or "").strip()
            if not url:
                chunk_sources.append(None)
                continue
            source = {"title": title or url, "url": url}
            all_sources.append(source)
            chunk_sources.append(source)

        for support in meta.get("groundingSupports") or []:
            if not isinstance(support, dict):
                continue
            seg = support.get("segment") or {}
            seg_text = (seg.get("text") or "").strip() if isinstance(seg, dict) else ""
            for idx in support.get("groundingChunkIndices") or []:
                if isinstance(idx, int) and 0 <= idx < len(chunk_sources) and chunk_sources[idx]:
                    support_entries.append({"source": chunk_sources[idx], "snippet": seg_text})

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


def _is_quota_or_credit_error(status_code: int | None, message: str) -> bool:
    if status_code in (402, 429):
        return True
    msg = message.lower()
    return (
        "429" in msg
        or "rate limit" in msg
        or "rate_limit" in msg
        or "quota" in msg
        or "insufficient credits" in msg
        or "credit" in msg
        or "resource_exhausted" in msg
    )


def _is_tool_validation_error(message: str) -> bool:
    msg = message.lower()
    return "tool call validation failed" in msg or "tool_use_failed" in msg or "not in request.tools" in msg


class ProviderAPIError(Exception):
    """Error returned by an AI provider with optional HTTP status code."""

    def __init__(self, message: str, status_code: int | None = None, provider: str = ""):
        super().__init__(message)
        self.status_code = status_code
        self.provider = provider


# Backwards-compatible alias for any external callers/tests
GroqAPIError = ProviderAPIError


def _call_groq_with_search(api_key: str, model: str, user_text: str) -> tuple[dict, str]:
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
        timeout=PROVIDER_TIMEOUT_SECONDS,
    )

    try:
        data = resp.json()
    except ValueError as exc:
        raise ProviderAPIError(
            f"Unexpected non-JSON response (HTTP {resp.status_code}).",
            status_code=resp.status_code,
            provider="groq",
        ) from exc

    if not resp.ok or "error" in data:
        err_obj = data.get("error") if isinstance(data, dict) else None
        err_msg = (
            err_obj.get("message")
            if isinstance(err_obj, dict) and err_obj.get("message")
            else f"HTTP {resp.status_code}"
        )
        raise ProviderAPIError(str(err_msg), status_code=resp.status_code, provider="groq")

    choices = data.get("choices") or []
    message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}
    raw_text = _extract_message_text(message)
    return data, raw_text


def _call_openrouter_with_search(api_key: str, model: str, user_text: str) -> tuple[dict, str]:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "HTTP-Referer": os.getenv("OPENROUTER_SITE_URL", "https://factora-fy7x.vercel.app"),
        "X-Title": os.getenv("OPENROUTER_APP_NAME", "Factora"),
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
    use_web = (os.getenv("OPENROUTER_WEB_SEARCH", "true").strip().lower() != "false")
    if use_web and ":online" not in model:
        payload["plugins"] = [{"id": "web", "max_results": 4}]

    resp = requests.post(
        OPENROUTER_API_URL,
        headers=headers,
        json=payload,
        timeout=PROVIDER_TIMEOUT_SECONDS,
    )

    try:
        data = resp.json()
    except ValueError as exc:
        raise ProviderAPIError(
            f"Unexpected non-JSON response (HTTP {resp.status_code}).",
            status_code=resp.status_code,
            provider="openrouter",
        ) from exc

    if not resp.ok or "error" in data:
        err_obj = data.get("error") if isinstance(data, dict) else None
        err_msg = (
            err_obj.get("message")
            if isinstance(err_obj, dict) and err_obj.get("message")
            else f"HTTP {resp.status_code}"
        )
        raise ProviderAPIError(str(err_msg), status_code=resp.status_code, provider="openrouter")

    choices = data.get("choices") or []
    message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}
    raw_text = _extract_message_text(message)
    return data, raw_text


def _call_gemini_with_search(api_key: str, model: str, user_text: str) -> tuple[dict, str]:
    url = GEMINI_API_URL_TEMPLATE.format(model=model)
    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
        "Connection": "close",
    }
    payload: dict = {
        "system_instruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [
            {
                "role": "user",
                "parts": [
                    {
                        "text": f"Fact-check the following text using web search, then write the final verdict as a plain-text JSON object:\n\n{user_text}"
                    }
                ],
            }
        ],
        "tools": [{"google_search": {}}],
        "generationConfig": {"temperature": 0.1},
    }

    resp = requests.post(
        url,
        headers=headers,
        json=payload,
        timeout=PROVIDER_TIMEOUT_SECONDS,
    )

    try:
        data = resp.json()
    except ValueError as exc:
        raise ProviderAPIError(
            f"Unexpected non-JSON response (HTTP {resp.status_code}).",
            status_code=resp.status_code,
            provider="gemini",
        ) from exc

    if not resp.ok or "error" in data:
        err_obj = data.get("error") if isinstance(data, dict) else None
        err_msg = (
            err_obj.get("message")
            if isinstance(err_obj, dict) and err_obj.get("message")
            else f"HTTP {resp.status_code}"
        )
        raise ProviderAPIError(str(err_msg), status_code=resp.status_code, provider="gemini")

    candidates = data.get("candidates") or []
    parts = (
        candidates[0].get("content", {}).get("parts", [])
        if candidates and isinstance(candidates[0], dict)
        else []
    )
    raw_text = "\n".join(
        p.get("text", "") for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str)
    )
    return data, raw_text


def _call_provider(provider: str, api_key: str, model: str, user_text: str) -> tuple[dict, str]:
    if provider == "groq":
        return _call_groq_with_search(api_key, model, user_text)
    if provider == "openrouter":
        return _call_openrouter_with_search(api_key, model, user_text)
    if provider == "gemini":
        return _call_gemini_with_search(api_key, model, user_text)
    raise ProviderAPIError(f"Unsupported provider: {provider}", status_code=500, provider=provider)


@app.route("/api/health", methods=["GET"])
@app.route("/health", methods=["GET"])
def health():
    configured = _get_configured_summary()
    return jsonify(
        {
            "status": "ok",
            "providers": list(configured.keys()),
            "models": configured,
        }
    ), 200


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

    candidates = _build_route_candidates()
    if not candidates:
        return jsonify(
            {
                "error": (
                    "Server configuration error: set at least one of GROQ_API_KEY, "
                    "OPENROUTER_API_KEY, or GEMINI_API_KEY in .env."
                )
            }
        ), 500

    now = time.time()
    active_routes = [
        c for c in candidates if _ROUTE_COOLDOWNS.get((c[0], c[1], c[3]), 0.0) <= now
    ]
    # If every route is cooling down, still try the ones whose cooldown expires soonest
    routes_to_try = active_routes or sorted(
        candidates, key=lambda c: _ROUTE_COOLDOWNS.get((c[0], c[1], c[3]), 0.0)
    )

    parsed = None
    last_response_data = None
    last_raw_text = ""
    used_provider = ""
    used_model = ""
    rate_limited_count = 0
    last_error_msg = ""

    for provider, key_idx, api_key, model in routes_to_try:
        route_key = (provider, key_idx, model)
        try:
            resp_data, raw_text = _call_provider(provider, api_key, model, text)
        except ProviderAPIError as exc:
            last_error_msg = str(exc)
            if _is_quota_or_credit_error(exc.status_code, last_error_msg):
                _ROUTE_COOLDOWNS[route_key] = time.time() + COOLDOWN_SECONDS
                rate_limited_count += 1
                continue
            if _is_tool_validation_error(last_error_msg) or (exc.status_code in (400, 404, 500, 502, 503, 504)):
                continue
            # Auth errors (401/403) -> skip this key/provider and try remaining providers
            continue
        except requests.RequestException as exc:
            last_error_msg = f"Unable to reach {provider}: {exc}"
            continue

        candidate_parsed = _parse_model_json(raw_text)
        if candidate_parsed is not None:
            parsed = candidate_parsed
            last_response_data = resp_data
            last_raw_text = raw_text
            used_provider = provider
            used_model = model
            break
        last_error_msg = "The AI returned an unexpected response format."

    if parsed is None or last_response_data is None:
        if rate_limited_count > 0 and rate_limited_count == len(routes_to_try):
            return jsonify(
                {"error": "All configured AI models hit their rate limit. Please wait a minute and try again."}
            ), 429
        return jsonify(
            {"error": f"AI service error: {last_error_msg or 'Please try again.'}"}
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

    return jsonify(
        {
            "claims": normalized_claims,
            "overall_verdict": overall_verdict,
            "provider": used_provider,
            "model": used_model,
        }
    ), 200


if __name__ == "__main__":
    host = "127.0.0.1"
    port = 5000
    print(f"Factora backend running at http://{host}:{port} (providers: {_get_configured_summary()})")
    app.run(host=host, port=port, debug=False)
