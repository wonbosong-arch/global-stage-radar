"""KIS token lifecycle shared by domestic and overseas collectors."""
from __future__ import annotations

import math
import sys
import time
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from threading import Lock

import requests

TOKEN_PATH = "/oauth2/tokenP"
TOKEN_REJECTION_CODES = frozenset({"EGW00121", "EGW00123"})
ISSUANCE_WINDOW = 65
RESERVATION_SECONDS = 300
WAIT_FOR_WRITER_SECONDS = 8
# A connect timeout means the request never reached KIS, so sending it again
# issues nothing twice. Requests timeouts do not bound elapsed time, so a shared
# reservation is checked again before every send.
CONNECT_RETRY_DELAYS = (5, 15, 30, 60)
KST = timezone(timedelta(hours=9))


class KISError(RuntimeError):
    """Raised when KIS authentication or price retrieval fails."""


class TokenStoreError(KISError):
    """The shared token record could not be safely read or updated."""


@dataclass(frozen=True)
class TokenState:
    token: str = field(default="", repr=False)
    expires_at: float = 0
    blocked_until: float = 0
    rejected: bool = False
    in_flight: bool = False

    def usable(self, now):
        return bool(self.token and not self.rejected and now < self.expires_at)


def network_error_category(error):
    """Name the kind of transport failure without exposing its text, URL or headers."""
    if isinstance(error, requests.exceptions.ConnectTimeout):
        return "connect_timeout"
    if isinstance(error, requests.exceptions.ReadTimeout):
        return "read_timeout"
    if isinstance(error, requests.exceptions.SSLError):
        return "tls"
    if isinstance(error, requests.exceptions.ProxyError):
        return "proxy"
    if isinstance(error, requests.exceptions.ConnectionError):
        # requests wraps urllib3's MaxRetryError, whose reason carries the cause.
        cause = error.args[0] if error.args else None
        name = type(getattr(cause, "reason", cause)).__name__
        return "dns" if name == "NameResolutionError" else "connection"
    return "other"


def response_payload(response, default=None):
    try:
        payload = response.json()
    except ValueError:
        return default
    return payload if isinstance(payload, dict) else default


def safe_kis_error_code(code):
    # Match only provider code families used in our diagnostics.
    if isinstance(code, str) and len(code) == 8 and code[:4] in {"EGW0", "OPSQ", "APBK"}:
        if code[4:].isascii() and code[4:].isdigit():
            return code
    return "no error code"


class KISTokenAuth:
    def __init__(self, session, base_url, app_key, app_secret, timeout, store=None):
        self.session = session
        self.base_url = base_url
        self.app_key = app_key
        self.app_secret = app_secret
        self.timeout = timeout
        self.store = store
        self.state = TokenState()
        self.lock = Lock()
        self.retry_after = 0

    def get(self, rejected=None):
        with self.lock:
            if rejected and self.state.token == rejected:
                self.state = replace(self.state, rejected=True)
            now = time.time()
            if self.state.usable(now):
                return self.state.token
            if now < self.retry_after:
                raise KISError("KIS token request failed: refresh temporarily deferred.")
            try:
                if self.store is None:
                    self._issue(self.state)
                else:
                    self._get_shared()
            except KISError:
                self.retry_after = time.time() + ISSUANCE_WINDOW
                self._event("refresh_failed")
                raise
            return self.state.token

    def reject(self, token):
        """Record rejection of the replay's token without initiating another refresh."""
        with self.lock:
            if self.state.token == token:
                self.state = replace(self.state, rejected=True)
            self.retry_after = time.time() + ISSUANCE_WINDOW
            self._event("refresh_failed")
            if self.store is not None:
                try:
                    state, version = self.store.read()
                    if state.token == token and not state.rejected and not state.in_flight:
                        self.store.write(replace(state, rejected=True), version)
                except TokenStoreError:
                    self._event("store_unavailable")

    def _get_shared(self):
        deadline = time.monotonic() + WAIT_FOR_WRITER_SECONDS
        while True:
            state, version = self.store.read()
            now = time.time()
            invalidate = self.state.rejected and state.token == self.state.token and not state.rejected
            if invalidate:
                state = replace(state, rejected=True)
            if state.usable(now):
                self.state = state
                self._event("shared_reuse")
                return
            if now >= state.blocked_until:
                # Reserve before the outbound request. Uncertain or failed writes
                # cannot authorize a POST, and abandoned reservations expire.
                reserved = replace(
                    state, in_flight=True,
                    blocked_until=now + max(RESERVATION_SECONDS, ISSUANCE_WINDOW + 4 * self.timeout),
                )
                reservation = self.store.write(reserved, version)
                if reservation is not None:
                    self._issue_and_publish(reserved, reservation)
                    return
            elif not state.in_flight:
                if not invalidate or self.store.write(state, version) is not None:
                    raise KISError("KIS token request failed: shared refresh is in cooldown.")
            if time.monotonic() >= deadline:
                raise KISError("KIS token request failed: shared refresh temporarily deferred.")
            time.sleep(0.5)

    def _issue_and_publish(self, reserved, version):
        # R2 limits writes to the same key to one per second.
        next_write = time.monotonic() + 1.1
        self._issue(reserved, lambda: self._still_reserved(reserved, version))
        time.sleep(max(0, next_write - time.monotonic()))
        try:
            if self.store.write(self.state, version) is None:
                self._event("store_unavailable")
        except TokenStoreError:
            # Keep the newly received token in this process. The persisted
            # reservation still blocks other processes from issuing immediately.
            self._event("store_unavailable")

    def _still_reserved(self, reserved, version):
        """True while this process owns the reservation with room for one more request."""
        # One request may take a connect and a read timeout, and KIS then allows
        # no other issuance for ISSUANCE_WINDOW.
        # The margin is a cushion, not a limit on how long a request can take.
        def has_room():
            return time.time() + ISSUANCE_WINDOW + 2 * self.timeout < reserved.blocked_until

        if not has_room():
            return False
        try:
            owned = self.store.read()[1] == version
        except TokenStoreError:
            self._event("store_unavailable")
            return False
        # The read itself takes time.
        return owned and has_room()

    def _issue(self, previous, may_send=lambda: True):
        if self.store is None and time.time() < previous.blocked_until:
            raise KISError("KIS token request failed: refresh temporarily deferred.")
        # The reservation write may itself have been slow.
        if not may_send():
            raise KISError("KIS token request failed: shared refresh temporarily deferred.")
        connect_delays = list(CONNECT_RETRY_DELAYS)
        rate_limit_retried = False
        while True:
            started_at = time.time()
            self._event("issuance_request")
            try:
                response = self.session.post(
                    self.base_url + TOKEN_PATH,
                    json={"grant_type": "client_credentials", "appkey": self.app_key, "appsecret": self.app_secret},
                    headers={"content-type": "application/json; charset=utf-8"},
                    timeout=self.timeout,
                    allow_redirects=False,
                )
            except requests.RequestException as error:
                category = network_error_category(error)
                if category == "connect_timeout" and connect_delays:
                    time.sleep(connect_delays.pop(0))
                    if may_send():
                        self._event("issuance_connect_retry")
                        continue
                raise KISError(f"KIS token request failed: network error ({category}).") from None
            payload = response_payload(response, default={})
            code = payload.get("error_code") or payload.get("msg_cd")
            if not response.ok and code == "EGW00133" and not rate_limit_retried:
                rate_limit_retried = True
                time.sleep(ISSUANCE_WINDOW)
                if may_send():
                    continue
            token = payload.get("access_token")
            if not response.ok or not self._valid_token(token):
                raise KISError(
                    f"KIS token request failed (HTTP {response.status_code}, {safe_kis_error_code(code)})."
                )
            expiry = self._expiry(payload, token, previous, started_at)
            if expiry <= time.time() or (token == previous.token and previous.rejected):
                raise KISError("KIS token request failed: provider returned an expired or rejected token.")
            self.state = TokenState(token, expiry, started_at + ISSUANCE_WINDOW)
            self._event("provider_reuse" if token == previous.token else "issuance_success")
            return

    @staticmethod
    def _valid_token(token):
        return (
            isinstance(token, str) and 0 < len(token) <= 4096
            and token.isascii() and token.isprintable() and " " not in token
        )

    def _expiry(self, payload, token, previous, started_at):
        absolute = payload.get("access_token_token_expired")
        if absolute is not None:
            try:
                expiry = datetime.strptime(absolute, "%Y-%m-%d %H:%M:%S").replace(tzinfo=KST).timestamp()
            except (TypeError, ValueError, OverflowError):
                raise KISError("KIS token request failed: invalid provider expiration.") from None
        elif token == previous.token:
            expiry = previous.expires_at
        elif self.store is None:
            try:
                lifetime = float(payload["expires_in"])
                if not math.isfinite(lifetime) or lifetime <= 0:
                    raise ValueError
                expiry = started_at + min(86400, lifetime)
            except (KeyError, TypeError, ValueError, OverflowError):
                raise KISError("KIS token request failed: missing or invalid expiration.") from None
        else:
            # KIS can return a preexisting value with a nominal expires_in.
            # Sharing it requires an expiration established by the provider.
            raise KISError("KIS token request failed: shared token has no absolute expiration.")
        return min(expiry, previous.expires_at) if token == previous.token else expiry

    @staticmethod
    def _event(name):
        print(f"KIS auth event={name} count=1", file=sys.stderr)
