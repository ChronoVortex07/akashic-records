"""Wire schemas for API v1. Mirrored by contracts/examples and the plugin's validators."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class HealthResponse(_Model):
    status: Literal["ok"]


class ServiceInfo(_Model):
    name: Literal["knowledge-api"]
    instance: str = Field(description="Operator-chosen label for this deployment")
    version: str = Field(description="Server software version")


class ApiInfo(_Model):
    version: int = Field(description="Breaking-change version; matches the /vN path prefix")
    revision: int = Field(description="Additive-change revision within the version")
    supported_versions: list[int]


class Capability(_Model):
    id: str
    version: int


class AuthInfo(_Model):
    token_id: str = Field(description="Public id of the device token used (not the secret)")
    token_name: str


class CapabilitiesResponse(_Model):
    service: ServiceInfo
    api: ApiInfo
    capabilities: list[Capability]
    auth: AuthInfo


class ConnectionTestRequest(_Model):
    nonce: str = Field(min_length=16, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


class ConnectionTestResponse(_Model):
    nonce: str
    server_time: str = Field(description="UTC, RFC 3339 with millisecond precision")
    request_id: str


class ErrorDetail(_Model):
    loc: list[str | int]
    msg: str


class ErrorBody(_Model):
    code: str
    message: str
    request_id: str
    details: list[ErrorDetail] | None = None
    supported_versions: list[int] | None = None


class ErrorEnvelope(_Model):
    error: ErrorBody
