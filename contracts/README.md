# Contracts

Wire contract for knowledge-api. Two artefacts, both checked in CI:

- `openapi.json` — generated from the backend (`python -m knowledge_api.cli openapi`). A backend
  test fails if it drifts from the code: regenerate it deliberately, and review the diff as an
  API change.
- `examples/` — shared fixtures, named `<Schema>--<case>.json`. **Both** test suites load every
  file: the backend validates it against its pydantic model, the plugin against its runtime
  validator. Files under `examples/invalid/` must be rejected by both.
- `examples/sync/` — sync contract fixtures validated by the backend. Task 9 adds the matching plugin parsers;
  keeping them nested until then prevents the root plugin fixture inventory from accepting unvalidated schemas.

Schemas: `HealthResponse`, `CapabilitiesResponse`, `ConnectionTestRequest`,
`ConnectionTestResponse`, `ErrorEnvelope`, `TokenResponse`, `CapabilitiesV2`,
`MeResponse`, and `DevicesResponse`, plus the sync schemas in `examples/sync/`. See `docs/api-contract.md` for
the rules.
