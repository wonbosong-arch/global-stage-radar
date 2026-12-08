"""Use the existing authenticated Site writer for private collection inputs."""
from hashlib import sha256

import requests

from china_private_delivery import MAX_BYTES
from sites.upload import writer_config


# Exact responses of a Worker deployed before a new private path was allowed:
# the generic writer route and the private source route respectively.
LEGACY_PATH_ERRORS = ({"error": "스냅샷 경로를 확인하세요."}, {"error": "비공개 저장 경로를 확인하세요."})


class SiteInputStore:
    def __init__(self, credentials, source):
        origin, self.headers = writer_config(credentials)
        self.prefix = origin + "/api/ingest/" + source + "-source/"

    def get(self, key, *, missing_ok=False, legacy_path_ok=False):
        with requests.get(self.prefix + key, headers=self.headers, stream=True,
                          timeout=(8, 40), allow_redirects=False) as response:
            if response.status_code == 400 and legacy_path_ok:
                # The previous Worker sends this exact response for an unrecognized
                # writer path. Other client or gateway failures still block publishing.
                try:
                    if response.json() in LEGACY_PATH_ERRORS:
                        return None, None
                except ValueError:
                    pass
            if response.status_code == 404 and missing_ok:
                # The Worker returns JSON for a missing key. A gateway error
                # must not be treated as an empty collection store.
                try:
                    missing = response.json() == {"missing": True}
                except ValueError:
                    missing = False
                if missing:
                    return None, None
            if response.status_code != 200 or not response.headers.get("ETag"):
                raise RuntimeError("Private Sites input read failed")
            data = bytearray()
            for chunk in response.iter_content(chunk_size=65536):
                data.extend(chunk)
                if len(data) > MAX_BYTES:
                    raise ValueError("Private Sites input exceeds size limit")
            return bytes(data), response.headers["ETag"]

    def put(self, key, payload, *, previous=None):
        if len(payload) > MAX_BYTES:
            raise ValueError("Private Sites input exceeds size limit")
        condition = {"If-Match": previous} if previous else {"If-None-Match": "*"}
        response = requests.put(self.prefix + key, data=payload, timeout=(8, 40),
                                allow_redirects=False, headers={
                                    **self.headers, **condition, "X-Radar-SHA256": sha256(payload).hexdigest(),
                                })
        if response.status_code != 200 or response.json() != {"stored": True}:
            raise RuntimeError("Private Sites input write failed")


class SiteChinaStore(SiteInputStore):
    def __init__(self, credentials):
        super().__init__(credentials, "china")
