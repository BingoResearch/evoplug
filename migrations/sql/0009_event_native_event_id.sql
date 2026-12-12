-- 0009_event_native_event_id.sql — probe arming needs the native event id that
-- participates in `event_key`. The value is part of the committed identity but
-- was previously kept only in the ingest draft and the journal payload, so the
-- attach-time probe intent could never be armed from an authenticated receipt.
-- Nullable and additive: rows committed before this migration (and hosts that
-- send no native event id) stay null and keep their current identity.
-- evoplug:directive:begin
-- evoplug:schema_major=4
-- evoplug:schema_minor=0
-- evoplug:directive:end

ALTER TABLE event_log ADD COLUMN native_event_id TEXT;
