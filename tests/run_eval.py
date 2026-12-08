import csv
import time
from pathlib import Path

import requests

API_URL = "http://127.0.0.1:5000"
CSV_PATH = Path(__file__).resolve().parent / "test_claims.csv"
REQUEST_DELAY_SECONDS = 1.5
TIMEOUT_SECONDS = 45


def check_health() -> bool:
    try:
        resp = requests.get(f"{API_URL}/health", timeout=5)
        return resp.status_code == 200 and resp.json().get("status") == "ok"
    except requests.RequestException:
        return False


def verify_claim(text: str) -> tuple[str, str]:
    """Call POST /verify and return (actual_verdict, error_message)."""
    for attempt in range(2):
        try:
            resp = requests.post(
                f"{API_URL}/verify",
                json={"text": text},
                timeout=TIMEOUT_SECONDS,
            )
        except requests.RequestException as exc:
            return "ERROR", str(exc)

        if resp.status_code == 429 and attempt == 0:
            time.sleep(15)
            continue

        try:
            data = resp.json()
        except ValueError:
            return "ERROR", f"Invalid JSON (HTTP {resp.status_code})"

        if not resp.ok:
            return "ERROR", data.get("error", f"HTTP {resp.status_code}")

        verdict = str(data.get("overall_verdict", "UNVERIFIED")).strip().upper()
        return verdict, ""

    return "ERROR", "Rate limited after retry"


def main():
    if not check_health():
        print(f"Cannot reach Factora backend at {API_URL}.")
        print("Start it first with: .\\venv\\Scripts\\python.exe backend\\app.py")
        raise SystemExit(1)

    with CSV_PATH.open(newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))

    print(f"Running {len(rows)} claims against {API_URL}/verify...\n")
    header = f"{'#':<3} {'Category':<15} {'Expected':<20} {'Actual':<20} {'Result':<6} Claim"
    print(header)
    print("-" * 105)

    passed = 0
    for row in rows:
        idx = row["id"]
        category = row["category"]
        claim = row["claim"]
        expected = row["expected_verdict"].strip().upper()

        actual, err = verify_claim(claim)
        if err:
            status = "ERROR"
        elif actual == expected:
            status = "PASS"
            passed += 1
        else:
            status = "FAIL"

        short_claim = (claim[:42] + "...") if len(claim) > 45 else claim
        print(f"{idx:<3} {category:<15} {expected:<20} {actual:<20} {status:<6} {short_claim}")
        if err:
            print(f"    -> Error: {err}")

        time.sleep(REQUEST_DELAY_SECONDS)

    total = len(rows)
    pct = (passed / total * 100) if total else 0.0
    print("-" * 105)
    print(f"Summary: {passed} / {total} passed ({pct:.1f}%)")


if __name__ == "__main__":
    main()
