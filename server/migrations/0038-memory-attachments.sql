ALTER TABLE memory_entries ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memory_entries ADD COLUMN event_key text;
ALTER TABLE memory_entries ADD COLUMN attachment_text text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX memory_entries_bot_event_key ON memory_entries(bot_id, event_key) WHERE event_key IS NOT NULL;

CREATE TABLE embedding_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  base_url text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  dimensions integer CHECK (dimensions IS NULL OR (dimensions >= 64 AND dimensions <= 4096)),
  secret jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO embedding_config(singleton) VALUES (true);

CREATE TABLE memory_embeddings (
  memory_id uuid PRIMARY KEY REFERENCES memory_entries(memory_id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  model text NOT NULL,
  dimensions integer NOT NULL CHECK (dimensions > 0),
  content_hash text NOT NULL,
  vector real[] NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_embeddings_bot_model ON memory_embeddings(bot_id, model, dimensions);
