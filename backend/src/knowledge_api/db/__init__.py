"""SQLite connection management and ordered schema migrations."""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import ContextManager

from knowledge_api.clock import SystemClock, format_utc

_MIGRATION_RE = re.compile(r"^(\d{4})_.+\.sql$")
_MIGRATIONS_DIR = Path(__file__).with_name("migrations")


class Database:
    def __init__(self, path: Path):
        self.path = path

    def connect(self) -> ContextManager[sqlite3.Connection]:
        """Open and configure a fresh SQLite connection for one unit of work."""

        return self._connection()

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:

        connection = sqlite3.connect(self.path)
        try:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA foreign_keys=ON")
            connection.execute("PRAGMA busy_timeout=5000")
            yield connection
        except BaseException:
            connection.rollback()
            raise
        else:
            connection.commit()
        finally:
            connection.close()

    def migrate(self) -> int:
        """Apply every packaged migration once and return the current version."""

        with self.connect() as connection:
            connection.execute(
                """CREATE TABLE IF NOT EXISTS schema_version (
                       version INTEGER PRIMARY KEY,
                       applied_at TEXT NOT NULL
                   )"""
            )
            applied = {
                row["version"]
                for row in connection.execute("SELECT version FROM schema_version")
            }

        for version, path in self._migrations():
            if version in applied:
                continue
            with self.connect() as connection:
                # BEGIN is part of the script because sqlite3.executescript() otherwise
                # commits a pending transaction before executing the migration.
                connection.executescript(f"BEGIN IMMEDIATE;\n{path.read_text(encoding='utf-8')}")
                connection.execute(
                    "INSERT INTO schema_version(version, applied_at) VALUES (?, ?)",
                    (version, format_utc(SystemClock().now())),
                )
            applied.add(version)

        return max(applied, default=0)

    @staticmethod
    def _migrations() -> list[tuple[int, Path]]:
        migrations: list[tuple[int, Path]] = []
        for path in _MIGRATIONS_DIR.iterdir():
            match = _MIGRATION_RE.fullmatch(path.name)
            if match is not None:
                migrations.append((int(match.group(1)), path))
        return sorted(migrations)
