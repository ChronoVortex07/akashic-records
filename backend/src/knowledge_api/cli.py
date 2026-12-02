"""Operator CLI: ``python -m knowledge_api.cli <command>``.

  tokens create --name NAME   create a device token; prints the token ONCE on stdout
  tokens list                 list token ids, names, dates and state (never secrets)
  tokens revoke ID            revoke a token (effective on the next request)
  admin create-owner --email E --name N
                              migrate the accounts database and create its sole owner
  secret init --path P        create a new 32-byte secret without overwriting
  secret init-pass-key --path P
                              create a new Ed25519 PKCS#8 pass key without overwriting
  openapi                     print the OpenAPI document (for contracts/openapi.json)
  check-config                validate KAPI_* settings, files, and data directory

The tokens file defaults to $KAPI_TOKENS_FILE (or /data/tokens.json); override with --file.
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from .accounts.email import normalize_email
from .accounts.oidc import load_providers
from .accounts.service import AccountService, AccountsError
from .audit import AuditLog
from .clock import SystemClock
from .config import ConfigError, Settings
from .credentials import load_secret_key
from .db import Database
from .tokens import TokenAdminError, TokenStore, TokenStoreError, create_token, load_records, revoke_token


def _tokens_file(args: argparse.Namespace) -> Path:
    if args.file:
        return Path(args.file)
    return Settings.from_env().tokens_file


def _cmd_create(args: argparse.Namespace) -> int:
    record, plaintext = create_token(_tokens_file(args), args.name)
    print(f"created token id={record.id} name={record.name!r}", file=sys.stderr)
    print("store it now in the device's Obsidian secret storage; it cannot be shown again.", file=sys.stderr)
    print(plaintext)
    return 0


def _cmd_list(args: argparse.Namespace) -> int:
    records = load_records(_tokens_file(args))
    if args.json:
        print(json.dumps([{k: getattr(r, k) for k in ("id", "name", "created_at", "revoked_at")} for r in records]))
        return 0
    if not records:
        print("no tokens")
        return 0
    for r in records:
        state = "active" if r.active else f"revoked {r.revoked_at}"
        print(f"{r.id}  {r.name:<24}  created {r.created_at}  {state}")
    return 0


def _cmd_revoke(args: argparse.Namespace) -> int:
    record = revoke_token(_tokens_file(args), args.token_id)
    print(f"revoked token id={record.id} name={record.name!r} at {record.revoked_at}")
    return 0


def _cmd_openapi(args: argparse.Namespace) -> int:
    from .app import build_fastapi

    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    print(json.dumps(build_fastapi(settings, TokenStore(settings.tokens_file)).openapi(), indent=2, sort_keys=True))
    return 0


def _data_dir_is_writable(path: Path) -> bool:
    probe = path / f".kapi-write-check-{secrets.token_hex(8)}"
    descriptor: int | None = None
    try:
        descriptor = os.open(
            probe,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL,
            0o600,
        )
        os.close(descriptor)
        descriptor = None
        probe.unlink()
    except OSError:
        if descriptor is not None:
            os.close(descriptor)
        try:
            probe.unlink(missing_ok=True)
        except OSError:
            pass
        return False
    return True


def _cmd_check_config(args: argparse.Namespace) -> int:
    settings = Settings.from_env()
    problems: list[str] = []

    try:
        load_secret_key(settings.secret_key_file)
    except ConfigError:
        problems.append("secret key file is missing, unreadable, or shorter than 32 bytes")

    if settings.sync_enabled:
        assert settings.internal_secret_file is not None
        assert settings.pass_signing_key_file is not None
        try:
            load_secret_key(settings.internal_secret_file)
        except ConfigError:
            problems.append(
                "internal secret file is missing, unreadable, or shorter than 32 bytes"
            )
        try:
            from .sync.passes import load_pass_keys

            load_pass_keys(
                settings.pass_signing_key_file,
                settings.pass_previous_key_file,
            )
        except ConfigError:
            problems.append("pass signing key file is invalid or unreadable")

    providers = []
    if settings.oidc_providers_file is not None:
        try:
            providers = load_providers(settings.oidc_providers_file)
        except ConfigError:
            problems.append("OIDC providers file or a client secret file is invalid or unreadable")

    if settings.email_backend == "smtp":
        if not settings.smtp_host:
            problems.append("SMTP host is required")
        if normalize_email(settings.smtp_from) is None:
            problems.append("SMTP from address is invalid")
        if settings.smtp_password_file is None:
            problems.append("SMTP password file is required and must be readable")
        else:
            try:
                settings.smtp_password_file.read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                problems.append("SMTP password file is required and must be readable")

    if (providers or settings.email_backend == "smtp") and not settings.public_url:
        problems.append("public URL is required when OIDC or SMTP is enabled")

    if not _data_dir_is_writable(settings.data_dir):
        problems.append("data directory is not writable")

    _active, error = TokenStore(settings.tokens_file).status()
    if error is not None:
        problems.append("tokens file is invalid or unreadable")

    if problems:
        for problem in problems:
            print(f"error: {problem}", file=sys.stderr)
        return 1
    print("configuration valid")
    return 0


def _cmd_secret_init(args: argparse.Namespace) -> int:
    path = Path(args.path)
    material = secrets.token_bytes(32)
    try:
        descriptor = os.open(
            path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL,
            0o600,
        )
    except FileExistsError as exc:
        raise ConfigError("secret key file already exists") from exc
    except OSError as exc:
        raise ConfigError("secret key file could not be created") from exc
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(material)
    except BaseException:
        try:
            path.unlink()
        except OSError:
            pass
        raise
    print(path)
    return 0


def _cmd_pass_key_init(args: argparse.Namespace) -> int:
    path = Path(args.path)
    material = Ed25519PrivateKey.generate().private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    try:
        descriptor = os.open(
            path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL,
            0o600,
        )
    except FileExistsError as exc:
        raise ConfigError("pass signing key file already exists") from exc
    except OSError as exc:
        raise ConfigError("pass signing key file could not be created") from exc
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(material)
    except BaseException:
        try:
            path.unlink()
        except OSError:
            pass
        raise
    print(path)
    return 0


def _cmd_create_owner(args: argparse.Namespace) -> int:
    settings = Settings.from_env()
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    database = Database(settings.data_dir / "akashic.db")
    database.migrate()
    clock = SystemClock()
    service = AccountService(database, AuditLog(database, clock), clock, settings)
    try:
        owner = service.create_owner(args.email, args.name)
    except AccountsError as exc:
        if exc.code == "conflict":
            print("error: an owner already exists", file=sys.stderr)
            return 2
        raise
    except ValueError:
        print("error: invalid email address", file=sys.stderr)
        return 2
    print(owner.id)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="knowledge_api.cli", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    tokens = sub.add_parser("tokens", help="manage device tokens")
    tsub = tokens.add_subparsers(dest="tokens_command", required=True)
    create = tsub.add_parser("create")
    create.add_argument("--name", required=True, help="device label, e.g. 'ipad' or 'windows-desktop'")
    create.set_defaults(func=_cmd_create)
    lst = tsub.add_parser("list")
    lst.add_argument("--json", action="store_true")
    lst.set_defaults(func=_cmd_list)
    revoke = tsub.add_parser("revoke")
    revoke.add_argument("token_id")
    revoke.set_defaults(func=_cmd_revoke)
    for p in (create, lst, revoke):
        p.add_argument("--file", help="tokens file path (default: $KAPI_TOKENS_FILE or /data/tokens.json)")

    admin = sub.add_parser("admin", help="manage account administration")
    asub = admin.add_subparsers(dest="admin_command", required=True)
    create_owner = asub.add_parser("create-owner", help="create the sole owner account")
    create_owner.add_argument("--email", required=True)
    create_owner.add_argument("--name", required=True)
    create_owner.set_defaults(func=_cmd_create_owner)

    secret = sub.add_parser("secret", help="manage service secrets")
    ssub = secret.add_subparsers(dest="secret_command", required=True)
    secret_init = ssub.add_parser("init", help="create a new service secret")
    secret_init.add_argument("--path", required=True)
    secret_init.set_defaults(func=_cmd_secret_init)
    pass_key_init = ssub.add_parser(
        "init-pass-key",
        help="create a new Ed25519 pass signing key",
    )
    pass_key_init.add_argument("--path", required=True)
    pass_key_init.set_defaults(func=_cmd_pass_key_init)

    sub.add_parser("openapi").set_defaults(func=_cmd_openapi)
    sub.add_parser("check-config").set_defaults(func=_cmd_check_config)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (TokenAdminError, TokenStoreError, ConfigError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
