CREATE TABLE thumbnails (
    version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
