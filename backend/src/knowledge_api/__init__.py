"""knowledge-api: the Akashic Records backend service (Phase 0)."""

__version__ = "0.1.0"

SERVICE_NAME = "knowledge-api"

# Wire-contract version. Bump API_VERSION only for breaking changes (new /vN prefix);
# bump API_REVISION for additive, backward-compatible changes.
API_VERSION = 1
# Revision history: 1 added the plugin-updates capability; 2 withdrew it (plugin delivery moved to the
# Obsidian community directory, ADR-010); 3 added notes sync; 4 added attachment sync.
# 5 added sharing routes and VaultInfo.owner_name.
# 6 added roots, root trash, and client-revision compatibility gates.
# 7 added nested roots, inherited access, and mount views.
# Clients must check capabilities, never assume them.
API_REVISION = 7
SUPPORTED_API_VERSIONS = (1, 2)
API_VERSION_HEADER = "X-Knowledge-Api-Version"
