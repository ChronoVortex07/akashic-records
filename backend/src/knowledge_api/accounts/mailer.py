"""Email delivery backends for sign-in messages."""

from __future__ import annotations

import os
import logging
import queue
import secrets
import smtplib
import ssl
import threading
from email.headerregistry import Address
from email.message import EmailMessage
from pathlib import Path
from typing import NamedTuple, Protocol

from knowledge_api.config import ConfigError, Settings

_log = logging.getLogger("knowledge_api.accounts.mailer")
_STOP = object()
_SHUTDOWN_TIMEOUT_SECONDS = 2.0
_QUEUE_GET_TIMEOUT_SECONDS = 0.25


class Mailer(Protocol):
    def send(self, to: str, subject: str, body: str) -> None: ...


class MailMessage(NamedTuple):
    to: str
    subject: str
    body: str


class BackgroundMailer:
    """Hand email to one bounded, lifecycle-managed sender thread."""

    def __init__(self, mailer: Mailer, *, capacity: int = 100) -> None:
        if capacity <= 0:
            raise ValueError("mailer queue capacity must be positive")
        self._mailer = mailer
        self._capacity = capacity
        self._queue: queue.Queue[MailMessage | object] = queue.Queue(capacity)
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._accepting = False
        self._stop_requested: threading.Event | None = None
        self._abort: threading.Event | None = None

    @property
    def thread_count(self) -> int:
        with self._lock:
            return int(self._thread is not None and self._thread.is_alive())

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            stop_requested = threading.Event()
            abort = threading.Event()
            work_queue = self._queue
            self._stop_requested = stop_requested
            self._abort = abort
            self._accepting = True
            self._thread = threading.Thread(
                target=self._run,
                args=(work_queue, stop_requested, abort),
                name="knowledge-api-mailer",
                daemon=True,
            )
            self._thread.start()

    def stop(self) -> None:
        with self._lock:
            thread = self._thread
            if thread is None:
                return
            self._accepting = False
            work_queue = self._queue
            stop_requested = self._stop_requested
            abort = self._abort
            assert stop_requested is not None and abort is not None
            stop_requested.set()
        try:
            work_queue.put_nowait(_STOP)
        except queue.Full:
            pass
        thread.join(timeout=_SHUTDOWN_TIMEOUT_SECONDS)
        if thread.is_alive():
            abort.set()
        dropped = self._discard_queued_messages(work_queue)
        if dropped:
            _log.error("mailer shutdown: %d queued messages dropped", dropped)
        with self._lock:
            if self._thread is thread:
                self._thread = None
                self._stop_requested = None
                self._abort = None
                self._queue = queue.Queue(self._capacity)

    def send(self, to: str, subject: str, body: str) -> None:
        message = MailMessage(to, subject, body)
        with self._lock:
            if not self._accepting:
                _log.error("mailer is not running; message dropped")
                return
            try:
                self._queue.put_nowait(message)
            except queue.Full:
                _log.error("mailer queue is full; message dropped")

    def _run(
        self,
        work_queue: queue.Queue[MailMessage | object],
        stop_requested: threading.Event,
        abort: threading.Event,
    ) -> None:
        while True:
            if abort.is_set():
                return
            try:
                item = work_queue.get(timeout=_QUEUE_GET_TIMEOUT_SECONDS)
            except queue.Empty:
                if stop_requested.is_set():
                    return
                continue
            try:
                if item is _STOP:
                    return
                assert isinstance(item, MailMessage)
                try:
                    self._mailer.send(item.to, item.subject, item.body)
                except Exception:
                    _log.error("background email delivery failed")
            finally:
                work_queue.task_done()

    def _discard_queued_messages(
        self, work_queue: queue.Queue[MailMessage | object]
    ) -> int:
        dropped = 0
        while True:
            try:
                item = work_queue.get_nowait()
            except queue.Empty:
                return dropped
            try:
                if isinstance(item, MailMessage):
                    dropped += 1
            finally:
                work_queue.task_done()


class SmtpMailer:
    """Deliver messages using the operator-configured SMTP relay."""

    def __init__(self, settings: Settings) -> None:
        self._host = settings.smtp_host
        self._port = settings.smtp_port
        self._username = settings.smtp_username
        self._from = settings.smtp_from
        self._starttls = settings.smtp_starttls
        self._password: str | None = None
        if settings.smtp_password_file is not None:
            try:
                self._password = settings.smtp_password_file.read_text(
                    encoding="utf-8"
                ).rstrip("\r\n")
            except (OSError, UnicodeError) as exc:
                raise ConfigError("SMTP password file could not be read") from exc

    def send(self, to: str, subject: str, body: str) -> None:
        try:
            recipient = Address(addr_spec=to)
        except (TypeError, ValueError):
            raise ValueError("invalid recipient address") from None

        message = EmailMessage()
        message["From"] = self._from
        message["To"] = recipient
        message["Subject"] = subject
        message.set_content(body)
        recipients = message["To"].addresses
        if len(recipients) != 1 or recipients[0].addr_spec != to:
            raise ValueError("invalid recipient address")

        with smtplib.SMTP(self._host, self._port, timeout=8) as smtp:
            if self._starttls:
                smtp.starttls(context=ssl.create_default_context())
            if self._username:
                smtp.login(self._username, self._password or "")
            smtp.send_message(message, to_addrs=[to])

    def __repr__(self) -> str:
        return (
            f"SmtpMailer(host={self._host!r}, port={self._port!r}, "
            f"starttls={self._starttls!r})"
        )


class FileMailer:
    """Write test messages to private, unpredictably named files."""

    def __init__(self, directory: Path) -> None:
        self._directory = directory
        self._directory.mkdir(parents=True, exist_ok=True)

    def send(self, to: str, subject: str, body: str) -> None:
        content = f"To: {to}\nSubject: {subject}\n\n{body}"
        while True:
            path = self._directory / f"message-{secrets.token_hex(16)}.txt"
            try:
                descriptor = os.open(
                    path,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                    0o600,
                )
            except FileExistsError:
                continue
            with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as output:
                output.write(content)
            return


class MemoryMailer:
    """Collect messages in memory for unit tests."""

    def __init__(self) -> None:
        self.messages: list[MailMessage] = []

    def send(self, to: str, subject: str, body: str) -> None:
        self.messages.append(MailMessage(to, subject, body))


class NullMailer:
    """Discard messages when email delivery is disabled."""

    def send(self, to: str, subject: str, body: str) -> None:
        return None


def build_mailer(settings: Settings) -> Mailer:
    if settings.email_backend == "smtp":
        return SmtpMailer(settings)
    if settings.email_backend == "file":
        if settings.email_file_dir is None:
            raise ConfigError("email file backend requires KAPI_EMAIL_FILE_DIR")
        return FileMailer(settings.email_file_dir)
    if settings.email_backend == "disabled":
        return NullMailer()
    raise ConfigError("unsupported email backend")
