import unittest
from unittest.mock import Mock, patch

import requests
from urllib3.exceptions import MaxRetryError, NameResolutionError, NewConnectionError

from kis_auth import CONNECT_RETRY_DELAYS, RESERVATION_SECONDS, KISError, KISTokenAuth
from refresh_candidate_prices import is_kis_auth_failure

SECRET = "do-not-log-this"


def wrapped(reason):
    return requests.exceptions.ConnectionError(MaxRetryError(None, f"/{SECRET}", reason=reason))


class TokenNetworkCategoryTests(unittest.TestCase):
    def test_issuance_names_the_failure_kind_without_leaking_details(self):
        cases = {
            "connect_timeout": requests.exceptions.ConnectTimeout(SECRET),
            "read_timeout": requests.exceptions.ReadTimeout(SECRET),
            "tls": requests.exceptions.SSLError(SECRET),
            "proxy": requests.exceptions.ProxyError(SECRET),
            "dns": wrapped(NameResolutionError("example.invalid", None, OSError(SECRET))),
            "connection": wrapped(NewConnectionError(None, SECRET)),
            "other": requests.exceptions.RequestException(SECRET),
        }
        for category, error in cases.items():
            with self.subTest(category=category):
                session = Mock()
                session.post.side_effect = error
                auth = KISTokenAuth(session, "https://example.invalid", "key", "secret", 20)
                with patch("kis_auth.time.sleep"), self.assertRaises(KISError) as raised:
                    auth.get()
                message = str(raised.exception)
                self.assertEqual(message, f"KIS token request failed: network error ({category}).")
                self.assertNotIn(SECRET, message)
                # The candidate collector still recognises it and keeps its single retry.
                self.assertTrue(is_kis_auth_failure(raised.exception))
                self.assertIn("network error", message)
                retries = len(CONNECT_RETRY_DELAYS) if category == "connect_timeout" else 0
                self.assertEqual(session.post.call_count, 1 + retries)


def issued():
    response = Mock(ok=True, status_code=200)
    response.json.return_value = {"access_token": "new-token", "expires_in": 86400}
    return response


class TokenConnectRetryTests(unittest.TestCase):
    def auth(self, *effects):
        session = Mock()
        session.post.side_effect = list(effects)
        return KISTokenAuth(session, "https://example.invalid", "key", "secret", 20), session

    def test_token_is_issued_once_the_connection_comes_back(self):
        timeout = requests.exceptions.ConnectTimeout(SECRET)
        auth, session = self.auth(timeout, timeout, issued())
        with patch("kis_auth.time.sleep") as sleep:
            self.assertEqual(auth.get(), "new-token")
            self.assertEqual(auth.get(), "new-token")
        self.assertEqual(session.post.call_count, 3)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], list(CONNECT_RETRY_DELAYS[:2]))

    def test_retries_are_bounded_and_fit_in_the_shared_reservation(self):
        auth, session = self.auth(*[requests.exceptions.ConnectTimeout(SECRET)] * 10)
        with patch("kis_auth.time.sleep"), self.assertRaisesRegex(KISError, "connect_timeout"):
            auth.get()
        # The next caller is deferred without another request.
        with self.assertRaisesRegex(KISError, "temporarily deferred"):
            auth.get()
        self.assertEqual(session.post.call_count, 1 + len(CONNECT_RETRY_DELAYS))
        worst = sum(CONNECT_RETRY_DELAYS) + 20 * (1 + len(CONNECT_RETRY_DELAYS))
        self.assertLess(worst + 65, RESERVATION_SECONDS)

    def test_a_request_that_may_have_reached_kis_is_not_resent(self):
        auth, session = self.auth(requests.exceptions.ReadTimeout(SECRET), issued())
        with patch("kis_auth.time.sleep"), self.assertRaisesRegex(KISError, "read_timeout"):
            auth.get()
        self.assertEqual(session.post.call_count, 1)


if __name__ == "__main__":
    unittest.main()
