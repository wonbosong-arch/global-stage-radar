import unittest
from unittest.mock import Mock

import requests
from urllib3.exceptions import MaxRetryError, NameResolutionError, NewConnectionError

from kis_auth import KISError, KISTokenAuth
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
                with self.assertRaises(KISError) as raised:
                    auth.get()
                message = str(raised.exception)
                self.assertEqual(message, f"KIS token request failed: network error ({category}).")
                self.assertNotIn(SECRET, message)
                # The candidate collector still recognises it and keeps its single retry.
                self.assertTrue(is_kis_auth_failure(raised.exception))
                self.assertIn("network error", message)
                self.assertEqual(session.post.call_count, 1)


if __name__ == "__main__":
    unittest.main()
