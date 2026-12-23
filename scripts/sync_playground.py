#!/usr/bin/env python3
"""Synchronize the website playground from the keel-playground release or checkout."""
from __future__ import annotations

import argparse
import hashlib
import io
import shutil
import tarfile
import tempfile
import urllib.request
from pathlib import Path

REPO = "keellang/keel-playground"
ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "site" / "static" / "playground"


def download(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "keellang.github.io-playground-sync"})
    with urllib.request.urlopen(request) as response:
        return response.read()


def verify_sha256(archive: bytes, checksums: bytes, filename: str) -> None:
    expected = None
    for line in checksums.decode("utf-8").splitlines():
        parts = line.split()
        if len(parts) >= 2 and Path(parts[-1].lstrip("*")).name == filename:
            expected = parts[0]
            break
    if expected is None:
        raise RuntimeError(f"{filename} is missing from SHA256SUMS.txt")
    actual = hashlib.sha256(archive).hexdigest()
    if actual != expected:
        raise RuntimeError(f"SHA256 mismatch for {filename}: expected {expected}, got {actual}")


def copy_tree(source: Path) -> None:
    if not source.is_dir():
        raise RuntimeError(f"playground source directory does not exist: {source}")
    with tempfile.TemporaryDirectory(prefix="keel-playground-") as temporary:
        staging = Path(temporary) / "playground"
        shutil.copytree(source, staging)
        if DEST.exists():
            shutil.rmtree(DEST)
        DEST.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(staging, DEST)
    index = DEST / "index.html"
    text = index.read_text(encoding="utf-8")
    text = text.replace("Keel", "Keel")
    text = text.replace("v1.0.0", "v1.2.0")
    index.write_text(text, encoding="utf-8", newline="\n")


def sync_release(tag: str) -> None:
    version = tag.removeprefix("v")
    filename = f"keel-playground-{version}-web.tar.gz"
    base = f"https://github.com/{REPO}/releases/download/{tag}"
    archive = download(f"{base}/{filename}")
    checksums = download(f"{base}/SHA256SUMS.txt")
    verify_sha256(archive, checksums, filename)
    with tempfile.TemporaryDirectory(prefix="keel-playground-") as temporary:
        root = Path(temporary)
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            tar.extractall(root, filter="data")
        candidates = [path for path in root.rglob("index.html") if path.parent.is_dir()]
        if not candidates:
            raise RuntimeError("release archive contains no playground index.html")
        copy_tree(candidates[0].parent)


def main() -> None:
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--from-dir", type=Path)
    source.add_argument("--release-tag")
    args = parser.parse_args()
    if args.from_dir:
        copy_tree(args.from_dir.resolve())
    else:
        sync_release(args.release_tag)
    print(f"Synchronized {DEST}")


if __name__ == "__main__":
    main()
