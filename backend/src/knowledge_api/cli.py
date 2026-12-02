"""Operator CLI: ``python -m knowledge_api.cli <command>``.

  tokens create --name NAME   create a device token; prints the token ONCE on stdout
  tokens list                 list token ids, names, dates and state (never secrets)
  tokens revoke ID            revoke a token (effective on the next request)
  admin create-owner --email E --name N
                              migrate the accounts database and create its sole owner
  openapi                     print the OpenAPI document (for contracts/openapi.json)
  check-config                validate KAPI_* settings and the tokens file

The tokens file defaults to $KAPI_TOKENS_FILE (or /data/tokens.json); override with --file.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .accounts.service import AccountService, AccountsError
from .audit import AuditLog
from .clock import SystemClock
from .config import ConfigError, Settings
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


def _cmd_check_config(args: argparse.Namespace) -> int:
    settings = Settings.from_env()
    active, error = TokenStore(settings.tokens_file).status()
    print(f"instance={settings.instance_name!r} tokens_file={settings.tokens_file} active_tokens={active}")
    if error is not None:
        print(f"tokens file error: {error}", file=sys.stderr)
        return 1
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
