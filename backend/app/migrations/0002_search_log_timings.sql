-- Store overall search latency and per-indexer timings/timeouts on search_logs.
ALTER TABLE search_logs ADD COLUMN duration_ms INTEGER;
ALTER TABLE search_logs ADD COLUMN indexer_timings TEXT NOT NULL DEFAULT '{}';
ALTER TABLE search_logs ADD COLUMN timed_out_indexers TEXT NOT NULL DEFAULT '[]';
