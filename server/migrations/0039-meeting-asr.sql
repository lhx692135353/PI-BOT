ALTER TABLE bot_runs DROP CONSTRAINT bot_runs_origin_check;
ALTER TABLE bot_runs ADD CONSTRAINT bot_runs_origin_check
  CHECK (origin IN ('user', 'agent', 'report', 'automation', 'voice', 'meeting'));

CREATE TABLE meeting_asr_providers (
  provider text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  app_id text NOT NULL DEFAULT '',
  secret_id text NOT NULL DEFAULT '',
  secret jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE meeting_recordings (
  recording_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES bot_messages(message_id) ON DELETE CASCADE,
  mime text NOT NULL,
  size integer NOT NULL CHECK (size > 0 AND size <= 83886080),
  body bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id)
);
