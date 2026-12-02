"""Wire schemas mirrored by contracts/examples and the plugin's validators."""

from __future__ import annotations

from typing import Annotated, Literal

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


class UserInfo(_Model):
    id: str
    email: str | None
    display_name: str
    role: Literal["owner", "admin", "member"]


class DeviceInfo(_Model):
    id: str
    name: str
    platform: Literal["windows", "macos", "linux", "android", "ios"]
    created_at: str
    last_seen_at: str
    current: bool


class DeviceAuthInfo(_Model):
    user: UserInfo
    device_session_id: str
    device_name: str


class CapabilitiesV2(_Model):
    service: ServiceInfo
    api: ApiInfo
    capabilities: list[Capability]
    auth: DeviceAuthInfo


class TokenResponse(_Model):
    access_token: str
    refresh_token: str
    expires_in: int
    device_session_id: str
    user: UserInfo


class MeResponse(_Model):
    user: UserInfo
    device: DeviceInfo


class DevicesResponse(_Model):
    devices: list[DeviceInfo]


class AuthorizationCodeGrant(_Model):
    grant_type: Literal["authorization_code"]
    code: str
    code_verifier: str
    device_name: str
    platform: str


class RefreshTokenGrant(_Model):
    grant_type: Literal["refresh_token"]
    refresh_token: str


TokenRequest = Annotated[
    AuthorizationCodeGrant | RefreshTokenGrant,
    Field(discriminator="grant_type"),
]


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
