-- 0010_journal_frame_locator.sql — the kernel source lookup has a bounded
-- byte budget, so scanning an era from offset 0 cannot reach a legal frame
-- behind more than that budget of history. This table stores the durable
-- segment and byte offset of each committed frame. It is derived metadata:
-- the journal and `journal_state` remain authoritative, and missing rows fall
-- back to the existing bounded scan.
-- evoplug:directive:begin
-- evoplug:schema_major=4
-- evoplug:schema_minor=0
-- evoplug:directive:end

CREATE TABLE journal_frame_locator (
  journal_id TEXT NOT NULL REFERENCES journal_state(journal_id) ON DELETE RESTRICT,
  first_commit_seq INTEGER NOT NULL,
  member_count INTEGER NOT NULL,
  frame_bytes INTEGER NOT NULL,
  frame_payload_hash TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  frame_offset INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (journal_id, first_commit_seq),
  CHECK (first_commit_seq > 0),
  CHECK (member_count >= 1 AND member_count <= 256),
  CHECK (frame_bytes > 0),
  CHECK (frame_offset >= 0),
  CHECK (length(relative_path) > 0),
  CHECK (length(frame_payload_hash) = 71 AND substr(frame_payload_hash, 1, 7) = 'sha256:')
) STRICT;

-- The quarantined tail's segment is part of the retirement proof. Nullable
-- for rows written before this column existed; recovery accepts a null row
-- only when the exact byte range matches one concrete segment.
ALTER TABLE quarantine ADD COLUMN segment_relative_path TEXT;
