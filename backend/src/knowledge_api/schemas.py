"""Wire schemas mirrored by contracts/examples and the plugin's validators."""

from __future__ import annotations

from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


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


class SyncInfo(_Model):
    url: str


class CapabilitiesV2(_Model):
    service: ServiceInfo
    api: ApiInfo
    capabilities: list[Capability]
    auth: DeviceAuthInfo
    sync: SyncInfo | None = None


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


_ID_PATTERN = r"^[0-9a-f]{32}$"
_SHA256_PATTERN = r"^[0-9a-f]{64}$"


class VaultInfo(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    name: str
    role: Literal["owner", "manager", "editor", "viewer"]


class VaultsResponse(_Model):
    vaults: list[VaultInfo]


class CreateVaultRequest(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    name: str


class CreateVaultResponse(_Model):
    vault: VaultInfo


class NodeView(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    parent_id: str | None = Field(pattern=_ID_PATTERN)
    name: str
    kind: Literal["folder", "note", "file"]
    revision: int = Field(ge=1)
    text_sha256: str | None = Field(pattern=_SHA256_PATTERN)


class TreeSnapshot(_Model):
    seq: int = Field(ge=0)
    nodes: list[NodeView]


class TreeOp(_Model):
    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "allOf": [
                {
                    "if": {"properties": {"type": {"const": "create"}}},
                    "then": {
                        "properties": {
                            "name": {"type": "string"},
                            "kind": {
                                "type": "string",
                                "enum": ["folder", "note", "file"],
                            },
                        },
                        "required": ["parent_id", "name", "kind"],
                    },
                },
                {
                    "if": {
                        "properties": {
                            "type": {
                                "enum": ["rename", "move", "delete"]
                            }
                        }
                    },
                    "then": {
                        "properties": {
                            "expected_revision": {
                                "type": "integer",
                                "minimum": 1,
                            }
                        },
                        "required": ["expected_revision"],
                    },
                },
            ]
        },
    )

    op_id: str = Field(pattern=_ID_PATTERN)
    type: Literal["create", "rename", "move", "delete", "restore"]
    node_id: str = Field(pattern=_ID_PATTERN)
    parent_id: str | None = Field(default=None, pattern=_ID_PATTERN)
    name: str | None = None
    kind: Literal["folder", "note", "file"] | None = None
    expected_revision: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def require_operation_fields(self) -> Self:
        if self.type == "create":
            required = {"parent_id", "name", "kind"}
            if (
                not required.issubset(self.model_fields_set)
                or self.name is None
                or self.kind is None
            ):
                raise ValueError(
                    "create requires parent_id, name, and kind"
                )
        if self.type in {"rename", "move", "delete"}:
            if (
                "expected_revision" not in self.model_fields_set
                or self.expected_revision is None
            ):
                raise ValueError(
                    f"{self.type} requires expected_revision"
                )
        return self


class ApplyOpsRequest(_Model):
    ops: list[TreeOp]


class OpResult(_Model):
    op_id: str = Field(pattern=_ID_PATTERN)
    status: Literal[
        "ok",
        "conflict",
        "name_taken",
        "invalid_name",
        "not_found",
        "invalid_parent",
    ]
    node: NodeView | None


class ApplyOpsResponse(_Model):
    results: list[OpResult]


class FeedEvent(_Model):
    seq: int = Field(ge=0)
    kind: Literal["node.upsert", "node.removed", "note.content"]
    node_id: str = Field(pattern=_ID_PATTERN)
    node: NodeView | None


class FeedPage(_Model):
    events: list[FeedEvent]
    last_seq: int = Field(ge=0)
    reset: bool


class TrashEntry(_Model):
    node_id: str = Field(pattern=_ID_PATTERN)
    name: str
    kind: Literal["folder", "note", "file"]
    original_parent_id: str | None = Field(pattern=_ID_PATTERN)
    deleted_at: str
    purge_after: str


class TrashResponse(_Model):
    entries: list[TrashEntry]


class EmptyTrashRequest(_Model):
    pass


class EmptyTrashResponse(_Model):
    purged: int = Field(ge=0)


class PassesRequest(_Model):
    node_ids: list[Annotated[str, Field(pattern=_ID_PATTERN)]]


class PassGrant(_Model):
    node_id: str = Field(pattern=_ID_PATTERN)
    pass_: str = Field(alias="pass")
    mode: Literal["read", "edit"]
    expires_in: int = Field(gt=0)


class PassesResponse(_Model):
    passes: list[PassGrant]


class VersionInfo(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    created_at: str
    reason: Literal["idle", "interval", "before-restore", "restored"]
    size: int = Field(ge=0)
    author_display_name: str | None


class VersionsResponse(_Model):
    versions: list[VersionInfo]


class VersionTextResponse(_Model):
    text: str


class RestoreVersionRequest(_Model):
    pass


class RestoreVersionResponse(_Model):
    restored: Literal[True]
