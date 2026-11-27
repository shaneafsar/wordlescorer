-- Perf indexes to cut D1 rows read (Nov 2026 billing review)
-- idx_analyzed_created: lets search ORDER BY created_at DESC LIMIT stop early
-- idx_global_wordle_date_solved: covering index for WordleRecords aggregation + distributions

CREATE INDEX IF NOT EXISTS idx_analyzed_created ON analyzed_posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_global_wordle_date_solved ON global_scores(wordle_number, date_key, solved_row);
