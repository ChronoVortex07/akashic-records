"""knowledge-api: the Learning Suite backend service (Phase 0)."""

__version__ = "0.1.0"

SERVICE_NAME = "knowledge-api"

# Wire-contract version. Bump API_VERSION only for breaking changes (new /vN prefix);
# bump API_REVISION for additive, backward-compatible changes.
API_VERSION = 1
API_REVISION = 1  # 1: plugin-updates capability (GET /v1/plugins, release files)
SUPPORTED_API_VERSIONS = (1,)
API_VERSION_HEADER = "X-Knowledge-Api-Version"
