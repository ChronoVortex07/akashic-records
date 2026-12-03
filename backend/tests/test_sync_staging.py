from __future__ import annotations

import hashlib
import os
import threading
from pathlib import Path

import pytest

from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.staging import KeyedLocks, StagingStore


UPLOAD_ID = "ab" * 16


def test_staging_writes_pieces_at_offsets_out_of_order(tmp_path: Path) -> None:
    staging = StagingStore(tmp_path / "staging")
    staging.create(UPLOAD_ID, 12)

    staging.write(UPLOAD_ID, 6, b"world!")
    staging.write(UPLOAD_ID, 0, b"hello ")

    assert staging.path(UPLOAD_ID).read_bytes() == b"hello world!"
    assert staging.ids() == {UPLOAD_ID}


def test_staging_sha256_streams_whole_file(tmp_path: Path) -> None:
    staging = StagingStore(tmp_path / "staging")
    data = (b"0123456789abcdef" * 131_072) + b"tail"
    staging.create(UPLOAD_ID, len(data))
    staging.write(UPLOAD_ID, 0, data)

    assert staging.sha256(UPLOAD_ID) == hashlib.sha256(data).hexdigest()


def test_staging_rejects_non_hex_upload_id(tmp_path: Path) -> None:
    root = tmp_path / "staging"
    staging = StagingStore(root)

    with pytest.raises(
        ValueError,
        match="upload_id must be 32 lowercase hexadecimal characters",
    ):
        staging.create("../x", 1)

    assert not root.exists()


def test_adopt_moves_file_into_content_address(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    staging = StagingStore(data_root / "staging")
    blobs = LocalBlobStore(data_root / "blobs")
    data = b"verified staged bytes"
    digest = hashlib.sha256(data).hexdigest()
    staging.create(UPLOAD_ID, len(data))
    staging.write(UPLOAD_ID, 0, data)
    source = staging.path(UPLOAD_ID)

    blobs.adopt(source, digest)

    assert not source.exists()
    assert blobs.get(digest) == data
    assert blobs.size(digest) == len(data)


def test_adopt_existing_blob_discards_source(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    blobs = LocalBlobStore(data_root / "blobs")
    data = b"already stored"
    digest = blobs.put(data)
    destination = data_root / "blobs" / digest[:2] / digest[2:4] / digest
    destination_inode = destination.stat().st_ino
    source = data_root / "staging" / UPLOAD_ID
    source.parent.mkdir(parents=True)
    source.write_bytes(data)

    blobs.adopt(source, digest)

    assert not source.exists()
    assert destination.read_bytes() == data
    assert destination.stat().st_ino == destination_inode


def test_adopt_concurrent_same_hash_preserves_first_installed_blob(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    data_root = tmp_path / "data"
    blobs = LocalBlobStore(data_root / "blobs")
    data = b"same verified bytes"
    digest = hashlib.sha256(data).hexdigest()
    destination = data_root / "blobs" / digest[:2] / digest[2:4] / digest
    sources = [
        data_root / "staging" / upload_id
        for upload_id in ("01" * 16, "02" * 16)
    ]
    sources[0].parent.mkdir(parents=True)
    for source in sources:
        source.write_bytes(data)

    replace_barrier = threading.Barrier(2)
    replace_lock = threading.Lock()
    installed_inodes: list[int] = []
    real_replace = os.replace

    def synchronised_replace(source: Path, target: Path) -> None:
        try:
            replace_barrier.wait(timeout=2)
        except threading.BrokenBarrierError:
            pass
        with replace_lock:
            real_replace(source, target)
            installed_inodes.append(target.stat().st_ino)

    monkeypatch.setattr(os, "replace", synchronised_replace)
    errors: list[BaseException] = []

    def adopt(source: Path) -> None:
        try:
            blobs.adopt(source, digest)
        except BaseException as error:
            errors.append(error)

    threads = [threading.Thread(target=adopt, args=(source,)) for source in sources]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=5)

    assert all(not thread.is_alive() for thread in threads)
    assert errors == []
    assert all(not source.exists() for source in sources)
    assert len(installed_inodes) == 1
    assert destination.stat().st_ino == installed_inodes[0]
    assert blobs.get(digest) == data


def test_read_range_returns_exact_slice(tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    data = b"0123456789"
    digest = blobs.put(data)

    assert blobs.read_range(digest, 3, 4) == b"3456"
    assert blobs.size(digest) == 10


def test_keyed_locks_serialise_same_key_only() -> None:
    locks = KeyedLocks()
    first_entered = threading.Event()
    release_first = threading.Event()
    same_key_entered = threading.Event()
    other_key_entered = threading.Event()

    def hold_first() -> None:
        with locks.hold("upload"):
            first_entered.set()
            release_first.wait(timeout=5)

    def hold_same_key() -> None:
        with locks.hold("upload"):
            same_key_entered.set()

    def hold_other_key() -> None:
        with locks.hold("other"):
            other_key_entered.set()

    first = threading.Thread(target=hold_first)
    same = threading.Thread(target=hold_same_key)
    other = threading.Thread(target=hold_other_key)
    first.start()
    assert first_entered.wait(timeout=1)
    same.start()
    other.start()

    try:
        assert other_key_entered.wait(timeout=1)
        assert not same_key_entered.wait(timeout=0.1)
    finally:
        release_first.set()
        first.join(timeout=5)
        same.join(timeout=5)
        other.join(timeout=5)

    assert not first.is_alive()
    assert not same.is_alive()
    assert not other.is_alive()
    assert same_key_entered.is_set()
