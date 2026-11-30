"""Package a verified Sites snapshot for import by its owner."""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re
from struct import pack


def package(bundle, destination):
    manifest = (bundle / "manifest.json").read_bytes()
    if not 2 <= len(manifest) <= 65536:
        raise ValueError("Snapshot manifest size is outside the supported range")
    files = json.loads(manifest)["files"]
    parts = []
    for entry in files:
        name = entry["name"]
        if not re.fullmatch(r"(catalog|bars-[a-f0-9]{2})\.json\.gz", name):
            raise ValueError("Unexpected snapshot filename")
        payload = (bundle / name).read_bytes()
        if len(payload) != entry["size"] or sha256(payload).hexdigest() != entry["sha256"]:
            raise ValueError("Snapshot file failed its manifest integrity check")
        parts.append(payload)

    with destination.open("xb") as output:
        output.write(b"RADARv1\n")
        output.write(pack(">I", len(manifest)))
        output.write(manifest)
        for payload in parts:
            output.write(payload)


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    package(args.bundle, args.destination)
