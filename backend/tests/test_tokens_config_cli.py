from __future__ import annotations

import json
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

import knowledge_api.__main__ as server_entrypoint
from knowledge_api import cli
from knowledge_api.config import ConfigError, Settings
from knowledge_api.db import Database
from knowledge_api.logs import JsonFormatter
from knowledge_api.tokens import (
    TokenAdminError,
    TokenStore,
    TokenStoreError,
    create_token,
    hash_token,
    load_records,
    revoke_token,
)


def test_create_stores_only_hash_with_private_mode(tokens_file: Path) -> None:
    record, plaintext = create_token(tokens_file, "ipad")
    assert plaintext.startswith(f"kapi_{record.id}_") and len(plaintext) == 5 + 12 + 1 + 43
    raw = tokens_file.read_text()
    assert plaintext not in raw and plaintext.split("_", 2)[2] not in raw
    assert json.loads(raw)["tokens"][0]["sha256"] == hash_token(plaintext)
    assert stat.S_IMODE(tokens_file.stat().st_mode) == 0o600


def test_tokens_are_individually_revocable(tokens_file: Path) -> None:
    _, ipad = create_token(tokens_file, "ipad")
    _, phone = create_token(tokens_file, "phone")
    store = TokenStore(tokens_file)
    assert store.authenticate(ipad).token_name == "ipad"
    revoke_token(tokens_file, ipad.split("_")[1])
    assert store.authenticate(ipad) is None
    assert store.authenticate(phone).token_name == "phone"


def test_revoke_is_idempotent_and_unknown_id_errors(tokens_file: Path) -> None:
    record, _ = create_token(tokens_file, "desk")
    first = revoke_token(tokens_file, record.id)
    assert revoke_token(tokens_file, record.id).revoked_at == first.revoked_at
    with pytest.raises(TokenAdminError):
        revoke_token(tokens_file, "ffffffffffff")


@pytest.mark.parametrize("name", ["", " lead", "x" * 65, "bad/name", "émoji"])
def test_invalid_names_rejected(tokens_file: Path, name: str) -> None:
    with pytest.raises(TokenAdminError):
        create_token(tokens_file, name)


@pytest.mark.parametrize(
    "content",
    ["[]", '{"version": 2, "tokens": []}', '{"version": 1}', '{"version": 1, "tokens": [{"id": "x"}]}',
     '{"version": 1, "tokens": [{"id": "UPPERCASE123", "name": "a", "sha256": "' + "0" * 64 + '", "created_at": "t"}]}'],
)
def test_malformed_store_raises(tokens_file: Path, content: str) -> None:
    tokens_file.write_text(content)
    with pytest.raises(TokenStoreError):
        TokenStore(tokens_file).authenticate("kapi_000000000000_" + "A" * 43)


def test_store_recovers_after_file_is_fixed(tokens_file: Path) -> None:
    _, token = create_token(tokens_file, "a")
    good = tokens_file.read_text()
    store = TokenStore(tokens_file)
    tokens_file.write_text("garbage")
    with pytest.raises(TokenStoreError):
        store.authenticate(token)
    tokens_file.write_text(good)
    assert store.authenticate(token) is not None


def test_settings_defaults_and_validation() -> None:
    s = Settings.from_env({})
    assert s.tokens_file == Path("/data/tokens.json") and s.expose_docs is False and s.max_body_bytes == 16384
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_MAX_BODY_BYTES": "10"})
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_REQUEST_TIMEOUT_S": "nan-ish"})
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_INSTANCE_NAME": "<script>"})
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_EXPOSE_DOCS": "maybe"})


def test_cli_create_list_revoke(tokens_file: Path, capsys) -> None:
    assert cli.main(["tokens", "create", "--name", "phone", "--file", str(tokens_file)]) == 0
    out = capsys.readouterr()
    token = out.out.strip()
    assert token.startswith("kapi_") and token not in out.err
    assert cli.main(["tokens", "list", "--json", "--file", str(tokens_file)]) == 0
    listed = json.loads(capsys.readouterr().out)
    assert listed[0]["name"] == "phone" and "sha256" not in listed[0]
    token_id = listed[0]["id"]
    assert cli.main(["tokens", "revoke", token_id, "--file", str(tokens_file)]) == 0
    assert not load_records(tokens_file)[0].active
    assert cli.main(["tokens", "revoke", "ffffffffffff", "--file", str(tokens_file)]) == 2


def test_cli_secret_init_creates_private_random_key_and_refuses_overwrite(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    sentinel = bytes(range(16)) + bytes(range(0x80, 0x90))
    requested_lengths: list[int] = []

    def fake_token_bytes(length: int) -> bytes:
        requested_lengths.append(length)
        return sentinel

    monkeypatch.setattr(cli.secrets, "token_bytes", fake_token_bytes)
    path = tmp_path / "secrets" / "kapi_secret_key"
    path.parent.mkdir()

    assert cli.main(["secret", "init", "--path", str(path)]) == 0
    output = capsys.readouterr()
    original = path.read_bytes()
    assert output.out.strip() == str(path) and output.err == ""
    assert requested_lengths == [32]
    assert len(sentinel) == 32 and original == sentinel
    assert any(value < 0x20 for value in original)
    assert any(value >= 0x80 for value in original)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600

    assert cli.main(["secret", "init", "--path", str(path)]) != 0
    assert path.read_bytes() == original
    assert "already exists" in capsys.readouterr().err.lower()


def test_cli_secret_init_creates_different_material_for_two_files(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    first = tmp_path / "first-secret"
    second = tmp_path / "second-secret"

    assert cli.main(["secret", "init", "--path", str(first)]) == 0
    assert cli.main(["secret", "init", "--path", str(second)]) == 0
    capsys.readouterr()

    assert len(first.read_bytes()) == len(second.read_bytes()) == 32
    assert first.read_bytes() != second.read_bytes()


@pytest.mark.parametrize(
    ("case", "expected_error"),
    [
        ("invalid_smtp_from", "SMTP from address is invalid"),
        ("unreadable_smtp_password", "SMTP password file is required and must be readable"),
        ("smtp_without_host", "SMTP host is required"),
        ("oidc_without_public_url", "public URL is required when OIDC or SMTP is enabled"),
        ("smtp_without_public_url", "public URL is required when OIDC or SMTP is enabled"),
        ("unwritable_data_dir", "data directory is not writable"),
        (
            "provider_with_missing_client_secret",
            "OIDC providers file or a client secret file is invalid or unreadable",
        ),
        (
            "unreadable_providers_file",
            "OIDC providers file or a client secret file is invalid or unreadable",
        ),
        ("sixteen_byte_secret_key", "secret key file is missing, unreadable, or shorter than 32 bytes"),
    ],
)
def test_check_config_rejects_invalid_configuration_without_printing_values(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case: str,
    expected_error: str,
) -> None:
    key_path = tmp_path / "sentinel-service-key"
    key_path.write_bytes(b"sentinel-valid-service-key-material")
    data_dir = tmp_path / "sentinel-writable-data"
    data_dir.mkdir()
    monkeypatch.setenv("KAPI_SECRET_KEY_FILE", str(key_path))
    monkeypatch.setenv("KAPI_DATA_DIR", str(data_dir))
    monkeypatch.setenv("KAPI_TOKENS_FILE", str(tmp_path / "sentinel-tokens.json"))
    monkeypatch.setenv("KAPI_EMAIL_BACKEND", "disabled")
    monkeypatch.setenv("KAPI_PUBLIC_URL", "https://sentinel-public.example")
    monkeypatch.delenv("KAPI_OIDC_PROVIDERS_FILE", raising=False)

    def configure_smtp() -> Path:
        password_path = tmp_path / "sentinel-smtp-password"
        password_path.write_text("sentinel-smtp-password-material")
        monkeypatch.setenv("KAPI_EMAIL_BACKEND", "smtp")
        monkeypatch.setenv("KAPI_SMTP_HOST", "sentinel-smtp.example")
        monkeypatch.setenv("KAPI_SMTP_FROM", "sentinel-sender@example.com")
        monkeypatch.setenv("KAPI_SMTP_PASSWORD_FILE", str(password_path))
        return password_path

    def configure_oidc(*, missing_secret: bool = False) -> None:
        secret_path = tmp_path / "sentinel-oidc-client-secret"
        if not missing_secret:
            secret_path.write_text("sentinel-oidc-secret-material")
        providers_path = tmp_path / "sentinel-oidc-providers.json"
        providers_path.write_text(
            json.dumps(
                [
                    {
                        "name": "sentinel",
                        "display_name": "Sentinel provider",
                        "issuer": "https://sentinel-issuer.example",
                        "client_id": "sentinel-client-id",
                        "client_secret_file": str(secret_path),
                    }
                ]
            )
        )
        monkeypatch.setenv("KAPI_OIDC_PROVIDERS_FILE", str(providers_path))

    if case == "invalid_smtp_from":
        configure_smtp()
        monkeypatch.setenv("KAPI_SMTP_FROM", "sentinel-invalid-address")
    elif case == "unreadable_smtp_password":
        password_path = configure_smtp()
        password_path.unlink()
        password_path.mkdir()
    elif case == "smtp_without_host":
        configure_smtp()
        monkeypatch.setenv("KAPI_SMTP_HOST", "")
    elif case == "oidc_without_public_url":
        configure_oidc()
        monkeypatch.setenv("KAPI_PUBLIC_URL", "")
    elif case == "smtp_without_public_url":
        configure_smtp()
        monkeypatch.setenv("KAPI_PUBLIC_URL", "")
    elif case == "unwritable_data_dir":
        data_dir.chmod(0o500)
    elif case == "provider_with_missing_client_secret":
        configure_oidc(missing_secret=True)
    elif case == "unreadable_providers_file":
        providers_path = tmp_path / "sentinel-providers-is-a-directory"
        providers_path.mkdir()
        monkeypatch.setenv("KAPI_OIDC_PROVIDERS_FILE", str(providers_path))
    elif case == "sixteen_byte_secret_key":
        short_secret = b"sentinel-16-byte"
        assert len(short_secret) == 16
        key_path.write_bytes(short_secret)
    else:  # pragma: no cover - the parameter list above is exhaustive
        raise AssertionError(f"unhandled case: {case}")

    assert cli.main(["check-config"]) != 0
    output = capsys.readouterr()
    combined = output.out + output.err
    assert output.out == ""
    assert output.err == f"error: {expected_error}\n"
    assert "sentinel" not in combined.lower()


def test_server_startup_migrates_empty_data_dir_before_creating_app(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("KAPI_DATA_DIR", str(tmp_path))
    observed: dict[str, int] = {}

    def create_after_migration(settings: Settings):
        database = Database(settings.data_dir / "akashic.db")
        with database.connect() as connection:
            observed["schema_version"] = connection.execute(
                "SELECT max(version) FROM schema_version"
            ).fetchone()[0]
        return SimpleNamespace(
            token_store=SimpleNamespace(status=lambda: (0, None))
        )

    monkeypatch.setattr(server_entrypoint, "create_app", create_after_migration)
    monkeypatch.setattr(server_entrypoint.uvicorn, "run", lambda *args, **kwargs: None)

    server_entrypoint.main()

    assert observed == {"schema_version": 10}


def test_json_formatter_emits_only_allowlisted_fields() -> None:
    import logging

    record = logging.LogRecord("x", logging.INFO, __file__, 1, "request", None, None)
    record.request_id = "req_1"
    record.authorization = "Bearer leak"  # not allowlisted: must not appear
    line = json.loads(JsonFormatter().format(record))
    assert line["request_id"] == "req_1" and "authorization" not in line
