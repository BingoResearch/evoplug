-- 0008_state_fact_stale_trigger.sql — §3.2 verification: a verified fact must
-- become stale when the branch switches, the file is modified again, or a test
-- targets an old artifact version. `stale_reason` already names the class of
-- invalidation; this nullable column records the committed event that caused
-- the transition so a replayed trigger is recognizable without widening the
-- closed `stale_reason` enum.
-- evoplug:directive:begin
-- evoplug:schema_major=4
-- evoplug:schema_minor=0
-- evoplug:directive:end

ALTER TABLE state_fact ADD COLUMN stale_trigger_event_id TEXT;

CREATE INDEX ix_fact_stale_trigger ON state_fact(stale_trigger_event_id)
  WHERE stale_trigger_event_id IS NOT NULL;
