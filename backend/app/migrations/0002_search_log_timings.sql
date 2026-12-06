-- Index search_logs.duration_ms after init_db ensures the timing columns exist.
CREATE INDEX IF NOT EXISTS ix_search_logs_duration_ms ON search_logs (duration_ms);
