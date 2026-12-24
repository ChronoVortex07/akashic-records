"""Wire schemas mirrored by contracts/examples and the plugin's validators."""

from __future__ import annotations

from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .accounts.email import normalize_email

_ID_PATTERN = r"^[0-9a-f]{32}$"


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
    used_bytes: int | None = Field(default=None, ge=0)
    quota_bytes: int | None = Field(default=None, ge=0)
    owner: str | None = None
    max_file_bytes: int | None = Field(default=None, ge=0)
    root_id: str | None = Field(default=None, pattern=_ID_PATTERN)


class ErrorEnvelope(_Model):
    error: ErrorBody


_SHA256_PATTERN = r"^[0-9a-f]{64}$"


class VaultInfo(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    name: str
    role: Literal["owner", "manager", "editor", "viewer"]
    owner_name: str


class RootParent(_Model):
    root_id: str = Field(pattern=_ID_PATTERN)
    mount_node_id: str = Field(pattern=_ID_PATTERN)


class RootInfo(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    name: str
    kind: Literal["folder", "file"]
    role: Literal["owner", "manager", "editor", "viewer"]
    owner_name: str
    parent: RootParent | None = None
    lead_root_id: str | None = Field(default=None, pattern=_ID_PATTERN)


class Person(_Model):
    user_id: str = Field(pattern=_ID_PATTERN)
    display_name: str
    role: Literal["owner", "manager", "editor", "viewer"]
    email: str | None
    inherited: bool = False
    inherited_role: Literal["manager", "editor", "viewer"] | None = None


class PendingInvitation(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    email: str
    role: Literal["manager", "editor", "viewer"]
    status: Literal["waiting", "declined"]
    created_at: str


class PeopleView(_Model):
    people: list[Person]
    invitations: list[PendingInvitation] | None


class CompanionView(_Model):
    root_id: str = Field(pattern=_ID_PATTERN)
    name: str
    kind: Literal["folder", "file"]


class Invitation(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    vault_id: str = Field(pattern=_ID_PATTERN)
    vault_name: str
    from_name: str
    role: Literal["manager", "editor", "viewer"]
    created_at: str
    companions: list[CompanionView]


class InvitationsResponse(_Model):
    invitations: list[Invitation]


class InviteRequest(_Model):
    email: str
    role: Literal["manager", "editor", "viewer"]
    with_roots: list[Annotated[str, Field(pattern=_ID_PATTERN)]] = Field(
        default_factory=list
    )

    @field_validator("email")
    @classmethod
    def normalized_email(cls, value: str) -> str:
        normalized = normalize_email(value)
        if normalized is None:
            raise ValueError("Invalid email address")
        return normalized


class InviteResponse(_Model):
    pass


class SetRoleRequest(_Model):
    role: Literal["manager", "editor", "viewer"]


class VaultsResponse(_Model):
    vaults: list[VaultInfo]


class RootsResponse(_Model):
    roots: list[RootInfo]


class Placement(_Model):
    root_id: str = Field(pattern=_ID_PATTERN)
    path: str


class PlacementsResponse(_Model):
    placements: list[Placement]


class PutPlacementRequest(_Model):
    path: str


class AccountFeedEvent(_Model):
    seq: int = Field(ge=1)
    kind: Literal[
        "root.added",
        "root.updated",
        "root.removed",
        "placement.changed",
    ]
    root_id: str = Field(pattern=_ID_PATTERN)
    root: RootInfo | None
    placement: str | None


class AccountFeedPage(_Model):
    events: list[AccountFeedEvent]
    cursor: int = Field(ge=0)
    reset: bool


class CreateRootRequest(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    name: str
    kind: Literal["folder", "file"]


class RenameRootRequest(_Model):
    name: str


class SplitRootRequest(_Model):
    node_id: str = Field(pattern=_ID_PATTERN)
    new_root_id: str = Field(pattern=_ID_PATTERN)
    intent_id: str = Field(pattern=_ID_PATTERN)


class GrantCompanionsRequest(_Model):
    root_ids: list[Annotated[str, Field(pattern=_ID_PATTERN)]]


class CreateVaultRequest(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    name: str


class CreateVaultResponse(_Model):
    vault: VaultInfo


class AcceptInvitationResponse(_Model):
    vault: VaultInfo


class FileContent(_Model):
    version_id: str = Field(pattern=_ID_PATTERN)
    sha256: str = Field(pattern=_SHA256_PATTERN)
    size: int = Field(ge=0)
    seq: int = Field(ge=1)
    thumbnail: bool = False


class IncomingContent(_Model):
    sha256: str = Field(pattern=_SHA256_PATTERN)
    size: int = Field(ge=0)
    received: int = Field(ge=0)
    device_name: str | None
    thumbnail: bool


class MountView(_Model):
    root_id: str = Field(pattern=_ID_PATTERN)
    kind: Literal["folder", "file"]


class NodeView(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    parent_id: str | None = Field(pattern=_ID_PATTERN)
    name: str
    kind: Literal["folder", "note", "file"]
    revision: int = Field(ge=1)
    text_sha256: str | None = Field(pattern=_SHA256_PATTERN)
    content: FileContent | None
    incoming: IncomingContent | None = None
    mount: MountView | None = None


class StorageInfo(_Model):
    used_bytes: int = Field(ge=0)
    quota_bytes: int = Field(ge=0)
    max_file_bytes: int = Field(ge=0)
    piece_bytes: int = Field(ge=0)
    mobile_download_bytes: int = Field(ge=0)


class StartUploadRequest(_Model):
    intent_id: str = Field(pattern=_ID_PATTERN)
    node_id: str = Field(pattern=_ID_PATTERN)
    sha256: str = Field(pattern=_SHA256_PATTERN)
    size: int = Field(ge=0)
    base_version_id: str | None = Field(pattern=_ID_PATTERN)


class ReplacedVersion(_Model):
    version_id: str = Field(pattern=_ID_PATTERN)
    device_name: str | None


class CommitResponse(_Model):
    node: NodeView
    version_id: str = Field(pattern=_ID_PATTERN)
    replaced: ReplacedVersion | None


class StartUploadResponse(_Model):
    status: Literal["open", "committed"]
    upload_id: str | None = Field(pattern=_ID_PATTERN)
    piece_bytes: int = Field(ge=0)
    missing: list[Annotated[int, Field(ge=0)]]
    result: CommitResponse | None


class PieceResponse(_Model):
    missing: list[Annotated[int, Field(ge=0)]]


class CommitUploadRequest(_Model):
    pass


class FileVersionInfo(_Model):
    id: str = Field(pattern=_ID_PATTERN)
    created_at: str
    reason: Literal["upload", "restored"]
    size: int = Field(ge=0)
    sha256: str = Field(pattern=_SHA256_PATTERN)
    device_name: str | None
    author_display_name: str | None


class FileVersionsResponse(_Model):
    versions: list[FileVersionInfo]


class RestoreFileRequest(_Model):
    pass


class RestoreFileResponse(_Model):
    node: NodeView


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
        "moved",
        "nested_root",
    ]
    node: NodeView | None
    root_id: str | None = Field(default=None, pattern=_ID_PATTERN)


class ApplyOpsResponse(_Model):
    results: list[OpResult]


class FeedEvent(_Model):
    seq: int = Field(ge=0)
    kind: Literal["node.upsert", "node.removed", "note.content", "root.mounted"]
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
