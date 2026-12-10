import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import requests

# Ensure backend/ is importable
ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "backend"))

import app as factora_app  # noqa: E402


class FactoraBackendTests(unittest.TestCase):
    def setUp(self):
        self.client = factora_app.app.test_client()

    def test_health_endpoint(self):
        resp = self.client.get("/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"status": "ok"})

    def test_verify_validation_errors(self):
        resp = self.client.post("/verify", json={})
        self.assertEqual(resp.status_code, 400)

        resp = self.client.post("/verify", json={"text": "   "})
        self.assertEqual(resp.status_code, 400)

        resp = self.client.post("/verify", json={"text": "a" * 3001})
        self.assertEqual(resp.status_code, 400)

    def test_verify_missing_api_key(self):
        with patch.dict(os.environ, {"GROQ_API_KEY": ""}, clear=False):
            resp = self.client.post("/verify", json={"text": "Water boils at 100C."})
        self.assertEqual(resp.status_code, 500)
        self.assertIn("GROQ_API_KEY", resp.get_json()["error"])

    def test_verify_groq_compound_success_with_executed_tools(self):
        model_json = json.dumps(
            {
                "claims": [
                    {
                        "claim": "The Eiffel Tower is in Paris.",
                        "verdict": "SUPPORTED",
                        "explanation": "Search results confirm the Eiffel Tower stands in Paris, France.",
                    }
                ],
                "overall_verdict": "SUPPORTED",
            }
        )
        mock_resp = MagicMock()
        mock_resp.ok = True
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": model_json,
                        "executed_tools": [
                            {
                                "type": "search",
                                "search_results": {
                                    "results": [
                                        {
                                            "url": "https://en.wikipedia.org/wiki/Eiffel_Tower",
                                            "title": "Eiffel Tower - Wikipedia",
                                            "content": "Search results confirm the Eiffel Tower stands in Paris, France.",
                                        }
                                    ]
                                },
                            }
                        ],
                    }
                }
            ]
        }

        with (
            patch.dict(
                os.environ,
                {"GROQ_API_KEY": "gsk_test", "GROQ_MODEL": "groq/compound"},
                clear=False,
            ),
            patch.object(factora_app.requests, "post", return_value=mock_resp) as mock_post,
        ):
            resp = self.client.post("/verify", json={"text": "The Eiffel Tower is in Paris."})

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["overall_verdict"], "SUPPORTED")
        self.assertEqual(len(data["claims"]), 1)
        self.assertEqual(
            data["claims"][0]["sources"],
            [
                {
                    "title": "Eiffel Tower - Wikipedia",
                    "url": "https://en.wikipedia.org/wiki/Eiffel_Tower",
                }
            ],
        )

        sent_payload = mock_post.call_args.kwargs["json"]
        self.assertEqual(sent_payload["model"], "groq/compound")
        self.assertNotIn("tools", sent_payload)

    def test_browser_search_added_for_gpt_oss_models(self):
        model_json = json.dumps(
            {
                "claims": [
                    {
                        "claim": "Water boils at 100C.",
                        "verdict": "SUPPORTED",
                        "explanation": "Confirmed at standard atmospheric pressure.",
                    }
                ],
                "overall_verdict": "SUPPORTED",
            }
        )
        mock_resp = MagicMock()
        mock_resp.ok = True
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "choices": [
                {
                    "message": {
                        "content": model_json,
                        "executed_tools": [
                            {
                                "type": "browser_search",
                                "search_results": [
                                    {
                                        "title": "Boiling Point of Water",
                                        "url": "https://example.com/boiling-point",
                                        "snippet": "Confirmed at standard atmospheric pressure.",
                                    }
                                ],
                            }
                        ],
                    }
                }
            ]
        }

        with (
            patch.dict(
                os.environ,
                {"GROQ_API_KEY": "gsk_test", "GROQ_MODEL": "openai/gpt-oss-120b"},
                clear=False,
            ),
            patch.object(factora_app.requests, "post", return_value=mock_resp) as mock_post,
        ):
            resp = self.client.post("/verify", json={"text": "Water boils at 100C."})

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(
            data["claims"][0]["sources"],
            [{"title": "Boiling Point of Water", "url": "https://example.com/boiling-point"}],
        )
        sent_payload = mock_post.call_args.kwargs["json"]
        self.assertEqual(sent_payload["tools"], [{"type": "browser_search"}])

    def test_forces_unverified_when_no_sources(self):
        model_json = json.dumps(
            {
                "claims": [
                    {
                        "claim": "An unverified event happened.",
                        "verdict": "SUPPORTED",
                        "explanation": "Model tried to guess.",
                    }
                ],
                "overall_verdict": "SUPPORTED",
            }
        )
        mock_resp = MagicMock()
        mock_resp.ok = True
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "choices": [{"message": {"content": model_json, "executed_tools": []}}]
        }

        with (
            patch.dict(os.environ, {"GROQ_API_KEY": "gsk_test"}, clear=False),
            patch.object(factora_app.requests, "post", return_value=mock_resp),
        ):
            resp = self.client.post("/verify", json={"text": "An unverified event happened."})

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["claims"][0]["verdict"], "UNVERIFIED")
        self.assertEqual(data["overall_verdict"], "UNVERIFIED")

    def test_retries_once_on_invalid_json(self):
        bad_resp = MagicMock()
        bad_resp.ok = True
        bad_resp.status_code = 200
        bad_resp.json.return_value = {"choices": [{"message": {"content": "not json"}}]}

        good_json = json.dumps(
            {
                "claims": [
                    {
                        "claim": "Mount Everest is the highest mountain above sea level.",
                        "verdict": "SUPPORTED",
                        "explanation": "Confirmed by geographic records.",
                    }
                ],
                "overall_verdict": "SUPPORTED",
            }
        )
        good_resp = MagicMock()
        good_resp.ok = True
        good_resp.status_code = 200
        good_resp.json.return_value = {
            "choices": [
                {
                    "message": {
                        "content": f"```json\n{good_json}\n```",
                        "executed_tools": [
                            {
                                "type": "search",
                                "search_results": {
                                    "results": [
                                        {
                                            "title": "Mount Everest",
                                            "url": "https://example.com/everest",
                                        }
                                    ]
                                },
                            }
                        ],
                    }
                }
            ]
        }

        with (
            patch.dict(os.environ, {"GROQ_API_KEY": "gsk_test"}, clear=False),
            patch.object(factora_app.requests, "post", side_effect=[bad_resp, good_resp]) as mock_post,
        ):
            resp = self.client.post("/verify", json={"text": "Mount Everest is the tallest."})

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(mock_post.call_count, 2)
        self.assertEqual(resp.get_json()["overall_verdict"], "SUPPORTED")

    def test_rate_limit_and_network_errors(self):
        rate_resp = MagicMock()
        rate_resp.ok = False
        rate_resp.status_code = 429
        rate_resp.json.return_value = {"error": {"message": "Rate limit exceeded"}}

        with (
            patch.dict(os.environ, {"GROQ_API_KEY": "gsk_test"}, clear=False),
            patch.object(factora_app.requests, "post", return_value=rate_resp),
        ):
            resp = self.client.post("/verify", json={"text": "Test claim"})
        self.assertEqual(resp.status_code, 429)

        with (
            patch.dict(os.environ, {"GROQ_API_KEY": "gsk_test"}, clear=False),
            patch.object(
                factora_app.requests,
                "post",
                side_effect=requests.ConnectionError("connection failed"),
            ) as mock_post,
        ):
            resp = self.client.post("/verify", json={"text": "Test claim"})
        self.assertEqual(resp.status_code, 502)
        self.assertEqual(mock_post.call_count, 2)

    def test_recovers_from_transient_connection_reset(self):
        good_json = json.dumps(
            {
                "claims": [
                    {
                        "claim": "Water boils at 100C.",
                        "verdict": "SUPPORTED",
                        "explanation": "Confirmed at standard atmospheric pressure.",
                    }
                ],
                "overall_verdict": "SUPPORTED",
            }
        )
        good_resp = MagicMock()
        good_resp.ok = True
        good_resp.status_code = 200
        good_resp.json.return_value = {
            "choices": [
                {
                    "message": {
                        "content": good_json,
                        "executed_tools": [
                            {
                                "type": "search",
                                "search_results": {
                                    "results": [
                                        {"title": "Water", "url": "https://example.com/water"}
                                    ]
                                },
                            }
                        ],
                    }
                }
            ]
        }

        with (
            patch.dict(os.environ, {"GROQ_API_KEY": "gsk_test"}, clear=False),
            patch.object(
                factora_app.requests,
                "post",
                side_effect=[requests.ConnectionError("ConnectionResetError(10054)"), good_resp],
            ) as mock_post,
        ):
            resp = self.client.post("/verify", json={"text": "Water boils at 100C."})

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(mock_post.call_count, 2)


if __name__ == "__main__":
    unittest.main()
