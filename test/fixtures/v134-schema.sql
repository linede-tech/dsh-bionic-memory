PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scratchpad (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0,
  t_created INTEGER NOT NULL,
  t_last INTEGER NOT NULL,
  s_0 REAL NOT NULL,
  e REAL NOT NULL,
  n REAL NOT NULL,
  k INTEGER NOT NULL DEFAULT 0,
  level_0_raw TEXT,
  level_1_summary TEXT,
  level_2_impression TEXT NOT NULL,
  emotion_tone TEXT,
  source_type TEXT NOT NULL DEFAULT 'agent_inferred',
  vector TEXT NOT NULL,
  keywords TEXT NOT NULL,
  vault_ids_ref TEXT NOT NULL DEFAULT '[]',
  schema_id TEXT,
  anchor INTEGER NOT NULL DEFAULT 0,
  faded INTEGER NOT NULL DEFAULT 0,
  last_exposed INTEGER NOT NULL DEFAULT 0,
  last_reconsolidated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS episodes_created ON episodes (t_created);
CREATE INDEX IF NOT EXISTS episodes_faded ON episodes (faded);

CREATE VIRTUAL TABLE IF NOT EXISTS verbatim_vault USING fts5(
  session_id,
  timestamp UNINDEXED,
  speaker UNINDEXED,
  exact_text,
  topic_tags,
  episode_id UNINDEXED,
  turn UNINDEXED,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS schemas (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_triggered INTEGER NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  stability_score REAL NOT NULL DEFAULT 0.5,
  pattern_summary TEXT NOT NULL,
  source_text TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'agent_inferred',
  vector TEXT NOT NULL,
  keywords TEXT NOT NULL,
  exception_anchors TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  avg_interval_hours REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS schemas_status ON schemas (status);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  rule TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  source TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0,
  last_used INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS dreams (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'manual',
  nrem TEXT NOT NULL DEFAULT '{}',
  narrative TEXT NOT NULL DEFAULT '',
  afterglow TEXT NOT NULL DEFAULT '',
  mood_before TEXT NOT NULL DEFAULT '{}',
  mood_after TEXT NOT NULL DEFAULT '{}',
  temperature REAL NOT NULL DEFAULT 1.25,
  model TEXT NOT NULL DEFAULT '',
  samples TEXT NOT NULL DEFAULT '[]',
  remembered_fraction REAL NOT NULL DEFAULT 0.2
);
CREATE INDEX IF NOT EXISTS dreams_started ON dreams (started_at);

CREATE TABLE IF NOT EXISTS journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS journal_at ON journal (at);

CREATE TABLE IF NOT EXISTS session_notes (
  session_id TEXT PRIMARY KEY,
  summary TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  last_user_at INTEGER NOT NULL DEFAULT 0,
  turn INTEGER NOT NULL DEFAULT 0,
  source_type TEXT NOT NULL DEFAULT 'agent_inferred'
);
CREATE INDEX IF NOT EXISTS session_notes_updated ON session_notes (updated_at);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0.5,
  UNIQUE (from_kind, from_id, to_kind, to_id, relation)
);
CREATE INDEX IF NOT EXISTS edges_from ON edges (from_kind, from_id);
CREATE INDEX IF NOT EXISTS edges_to ON edges (to_kind, to_id);

-- ---------------------------------------------------------------------------
-- Global bionic-soul dual-modal cortex. The engine keeps writing the legacy
-- internal tables above; these three canonical tables are the public left-brain
-- surface and are kept byte-for-byte in sync by triggers.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS episodic_memories (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0,
  t_created INTEGER NOT NULL,
  t_last INTEGER NOT NULL,
  s_0 REAL NOT NULL,
  e REAL NOT NULL,
  n REAL NOT NULL,
  k INTEGER NOT NULL DEFAULT 0,
  level_0_raw TEXT,
  level_1_summary TEXT,
  level_2_impression TEXT NOT NULL,
  embedding TEXT NOT NULL,
  emotion_tone TEXT,
  source_type TEXT NOT NULL DEFAULT 'agent_inferred',
  keywords TEXT NOT NULL,
  vault_ids_ref TEXT NOT NULL DEFAULT '[]',
  schema_id TEXT,
  anchor INTEGER NOT NULL DEFAULT 0,
  faded INTEGER NOT NULL DEFAULT 0,
  last_reconsolidated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS episodic_memories_created ON episodic_memories (t_created);
CREATE INDEX IF NOT EXISTS episodic_memories_faded ON episodic_memories (faded);

CREATE TABLE IF NOT EXISTS agent_hypotheses (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0,
  t_created INTEGER NOT NULL,
  t_last INTEGER NOT NULL,
  s_0 REAL NOT NULL,
  e REAL NOT NULL,
  n REAL NOT NULL,
  k INTEGER NOT NULL DEFAULT 0,
  level_0_raw TEXT,
  level_1_summary TEXT,
  level_2_impression TEXT NOT NULL,
  embedding TEXT NOT NULL DEFAULT '[]',
  emotion_tone TEXT,
  keywords TEXT NOT NULL DEFAULT '[]',
  vault_ids_ref TEXT NOT NULL DEFAULT '[]',
  schema_id TEXT,
  anchor INTEGER NOT NULL DEFAULT 0,
  faded INTEGER NOT NULL DEFAULT 0,
  last_reconsolidated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agent_hypotheses_created ON agent_hypotheses (t_created);

CREATE TABLE IF NOT EXISTS compressed_schemas (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_triggered INTEGER NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  stability_score REAL NOT NULL DEFAULT 0.5,
  pattern_summary TEXT NOT NULL,
  source_text TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'agent_inferred',
  embedding TEXT NOT NULL,
  keywords TEXT NOT NULL,
  exception_anchors TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  avg_interval_hours REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS memory_edges (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0.5,
  anchor TEXT NOT NULL DEFAULT ''
);

INSERT OR REPLACE INTO episodic_memories (
  id, session_id, turn, t_created, t_last, s_0, e, n, k,
  level_0_raw, level_1_summary, level_2_impression, embedding,
  emotion_tone, source_type, keywords, schema_id, anchor, faded
)
SELECT
  id, session_id, turn, t_created, t_last, s_0, e, n, k,
  level_0_raw, level_1_summary, level_2_impression, vector,
  emotion_tone, source_type, keywords, schema_id, anchor, faded
FROM episodes;

INSERT OR REPLACE INTO compressed_schemas (
  id, created_at, last_triggered, occurrence_count, stability_score,
  pattern_summary, source_text, source_type, embedding, keywords,
  exception_anchors, status, avg_interval_hours
)
SELECT
  id, created_at, last_triggered, occurrence_count, stability_score,
  pattern_summary, source_text, source_type, vector, keywords,
  exception_anchors, status, avg_interval_hours
FROM schemas;

INSERT OR REPLACE INTO memory_edges (
  id, at, from_kind, from_id, to_kind, to_id, relation, weight, anchor
)
SELECT id, at, from_kind, from_id, to_kind, to_id, relation, weight, ''
FROM edges;

CREATE TRIGGER IF NOT EXISTS schemas_mirror_insert
AFTER INSERT ON schemas
BEGIN
  INSERT OR REPLACE INTO compressed_schemas (
    id, created_at, last_triggered, occurrence_count, stability_score,
    pattern_summary, source_text, source_type, embedding, keywords,
    exception_anchors, status, avg_interval_hours
  ) VALUES (
    NEW.id, NEW.created_at, NEW.last_triggered, NEW.occurrence_count, NEW.stability_score,
    NEW.pattern_summary, NEW.source_text, NEW.source_type, NEW.vector, NEW.keywords,
    NEW.exception_anchors, NEW.status, NEW.avg_interval_hours
  );
END;

CREATE TRIGGER IF NOT EXISTS schemas_mirror_update
AFTER UPDATE ON schemas
BEGIN
  INSERT OR REPLACE INTO compressed_schemas (
    id, created_at, last_triggered, occurrence_count, stability_score,
    pattern_summary, source_text, source_type, embedding, keywords,
    exception_anchors, status, avg_interval_hours
  ) VALUES (
    NEW.id, NEW.created_at, NEW.last_triggered, NEW.occurrence_count, NEW.stability_score,
    NEW.pattern_summary, NEW.source_text, NEW.source_type, NEW.vector, NEW.keywords,
    NEW.exception_anchors, NEW.status, NEW.avg_interval_hours
  );
END;

CREATE TRIGGER IF NOT EXISTS schemas_mirror_delete
AFTER DELETE ON schemas
BEGIN
  DELETE FROM compressed_schemas WHERE id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS edges_mirror_insert
AFTER INSERT ON edges
BEGIN
  INSERT OR REPLACE INTO memory_edges (
    id, at, from_kind, from_id, to_kind, to_id, relation, weight, anchor
  ) VALUES (
    NEW.id, NEW.at, NEW.from_kind, NEW.from_id, NEW.to_kind, NEW.to_id, NEW.relation, NEW.weight, ''
  );
END;

CREATE TRIGGER IF NOT EXISTS edges_mirror_delete
AFTER DELETE ON edges
BEGIN
  DELETE FROM memory_edges WHERE id = OLD.id;
END;
