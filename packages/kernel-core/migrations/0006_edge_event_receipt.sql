-- Durable receipt for a device event (F05).
--
-- Dedupe was an in-process Set plus a SELECT, so two concurrent deliveries both
-- passed and a restart forgot everything. This index makes "one receipt per
-- device+idempotencyId" a database fact.
--
-- `archive_events` is append-only (trg_archive_events_immutable blocks UPDATE and
-- DELETE); a UNIQUE index does not conflict with that trigger — it only rejects a
-- second INSERT of the same key, which is exactly the dedupe we need.
CREATE UNIQUE INDEX IF NOT EXISTS uq_archive_events_edge_receipt
    ON archive_events (source_id, (payload_json->>'idempotencyId'))
    WHERE event_category LIKE 'EDGE\_%';
