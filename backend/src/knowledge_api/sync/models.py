"""Domain models for synchronized vault trees and their change feed."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, TypeAlias

from .policy import VaultRole

NodeKind: TypeAlias = Literal["folder", "note", "file"]
RootKind: TypeAlias = Literal["folder", "file"]
TreeOpType: TypeAlias = Literal["create", "rename", "move", "delete", "restore"]
OpStatus: TypeAlias = Literal[
    "ok",
    "conflict",
    "name_taken",
    "invalid_name",
    "not_found",
    "invalid_parent",
    "moved",
    "nested_root",
]
FeedKind: TypeAlias = Literal[
    "node.upsert", "node.removed", "note.content", "root.mounted"
]


@dataclass(frozen=True)
class RootParent:
    root_id: str
    mount_node_id: str


@dataclass(frozen=True)
class MountView:
    root_id: str
    kind: RootKind


@dataclass(frozen=True)
class Vault:
    id: str
    name: str
    role: VaultRole
    owner_name: str


@dataclass(frozen=True)
class Root:
    id: str
    name: str
    kind: RootKind
    role: VaultRole
    owner_name: str
    parent: RootParent | None = None
    lead_root_id: str | None = None


@dataclass(frozen=True)
class Person:
    user_id: str
    display_name: str
    role: VaultRole
    email: str | None
    inherited: bool = False
    # The role held from folders above, shown only to people who can change roles.
    inherited_role: VaultRole | None = None


@dataclass(frozen=True)
class PendingInvitation:
    id: str
    email: str
    role: VaultRole
    status: Literal["waiting", "declined"]
    created_at: str


@dataclass(frozen=True)
class PeopleView:
    people: list[Person]
    invitations: list[PendingInvitation] | None


@dataclass(frozen=True)
class CompanionView:
    root_id: str
    name: str
    kind: RootKind


@dataclass(frozen=True)
class Invitation:
    id: str
    vault_id: str
    vault_name: str
    from_name: str
    role: VaultRole
    created_at: str
    companions: list[CompanionView] = field(default_factory=list)


@dataclass(frozen=True)
class FileContent:
    version_id: str
    sha256: str
    size: int
    seq: int
    thumbnail: bool = False


@dataclass(frozen=True)
class IncomingContent:
    sha256: str
    size: int
    received: int
    device_name: str | None
    thumbnail: bool


@dataclass(frozen=True)
class NodeView:
    id: str
    parent_id: str | None
    name: str
    kind: NodeKind
    revision: int
    text_sha256: str | None
    content: FileContent | None
    incoming: IncomingContent | None = None
    mount: MountView | None = None


@dataclass(frozen=True)
class TreeSnapshot:
    seq: int
    nodes: list[NodeView]


@dataclass(frozen=True)
class TreeOp:
    op_id: str
    type: TreeOpType
    node_id: str
    parent_id: str | None = None
    name: str | None = None
    kind: NodeKind | None = None
    expected_revision: int | None = None


@dataclass(frozen=True)
class OpResult:
    op_id: str
    status: OpStatus
    node: NodeView | None
    root_id: str | None = None


@dataclass(frozen=True)
class FeedEvent:
    seq: int
    kind: FeedKind
    node_id: str
    node: NodeView | None


@dataclass(frozen=True)
class FeedPage:
    events: list[FeedEvent]
    last_seq: int
    reset: bool


@dataclass(frozen=True)
class TrashEntry:
    node_id: str
    name: str
    kind: NodeKind
    original_parent_id: str | None
    deleted_at: str
    purge_after: str
