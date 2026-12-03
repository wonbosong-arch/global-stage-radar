"""Encrypted token records in a dedicated, private Cloudflare R2 bucket."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import os
import re
import time
from dataclasses import asdict, fields

from kis_auth import KISError, KISTokenAuth, TokenState, TokenStoreError

MAX_RECORD_BYTES = 8192
CONFIG = "KIS_TOKEN_STORE_CONFIG"


class R2TokenStore:
    def __init__(self, client, bucket, encryption_key, base_url, app_key):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        self.client = client
        self.bucket = bucket
        self.cipher = AESGCM(hmac.digest(encryption_key, b"kis-token-aead-v1", "sha256"))
        identity = f"{base_url}\0{app_key}".encode()
        digest = hmac.new(encryption_key, b"kis-token-object-v1\0" + identity, hashlib.sha256).hexdigest()
        self.key = f"v1/{digest}"
        self.context = f"{bucket}/{self.key}".encode()

    def read(self):
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=self.key)
            body = response["Body"]
            try:
                encrypted = body.read(MAX_RECORD_BYTES + 1)
            finally:
                body.close()
            if len(encrypted) > MAX_RECORD_BYTES:
                raise ValueError
            record = json.loads(self.cipher.decrypt(encrypted[:12], encrypted[12:], self.context))
            if not isinstance(record, dict) or record.keys() != {item.name for item in fields(TokenState)}:
                raise ValueError
            state = TokenState(**record)
            version = response["ETag"]
            if (
                not isinstance(version, str) or not version
                or type(state.rejected) is not bool or type(state.in_flight) is not bool
                or any(type(value) not in (int, float) or not math.isfinite(value) or value < 0
                       for value in (state.expires_at, state.blocked_until))
                or (state.token != "" and not KISTokenAuth._valid_token(state.token))
            ):
                raise ValueError
            return state, version
        except Exception as error:
            code, _ = self._error(error)
            if code == "NoSuchKey":
                return TokenState(), None
            raise TokenStoreError("KIS token request failed: shared store read unavailable.") from None

    def write(self, state, version):
        try:
            nonce = os.urandom(12)
            body = nonce + self.cipher.encrypt(nonce, json.dumps(asdict(state)).encode(), self.context)
            condition = {"IfNoneMatch": "*"} if version is None else {"IfMatch": version}
            for attempt in range(2):
                try:
                    response = self.client.put_object(Bucket=self.bucket, Key=self.key, Body=body, **condition)
                    updated = response["ETag"]
                    if not isinstance(updated, str) or not updated:
                        raise ValueError
                    return updated
                except Exception as error:
                    code, status = self._error(error)
                    if status == 412 or code in {"PreconditionFailed", "ConditionalRequestConflict"}:
                        return None
                    if attempt == 0 and status == 429:
                        time.sleep(1.1)
                        continue
                    raise
        except Exception:
            raise TokenStoreError("KIS token request failed: shared store write unavailable.") from None

    @staticmethod
    def _error(error):
        response = getattr(error, "response", None) or {}
        return response.get("Error", {}).get("Code"), response.get("ResponseMetadata", {}).get("HTTPStatusCode")


def configured_token_store(base_url, app_key):
    raw = os.getenv(CONFIG)
    if raw is None or raw == "":
        return None
    try:
        config = json.loads(raw)
        account = config["account_id"]
        bucket = config["bucket"]
        access_key = config["access_key_id"]
        secret = config["secret_access_key"]
        if (
            not re.fullmatch("[0-9a-f]{32}", account)
            or not re.fullmatch("[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket)
            or not all(isinstance(value, str) and value.strip() for value in (access_key, secret))
        ):
            raise ValueError
        encryption_key = base64.b64decode(config["encryption_key"], validate=True)
        if len(encryption_key) != 32:
            raise ValueError
        import boto3
        from botocore.config import Config

        client = boto3.client(
            "s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com", region_name="auto",
            aws_access_key_id=access_key, aws_secret_access_key=secret,
            config=Config(
                connect_timeout=3, read_timeout=3, retries={"total_max_attempts": 1},
                request_checksum_calculation="when_required", response_checksum_validation="when_required",
                s3={"addressing_style": "path"},
            ),
        )
        return R2TokenStore(client, bucket, encryption_key, base_url, app_key)
    except Exception:
        raise KISError("KIS token request failed: invalid shared store configuration.") from None
