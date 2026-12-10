-- 0040: Unify Agent Harness in the cloud and treat client devices & VMs as unified Computer Nodes.

-- 1. Close any leftover active device-executed runs/tasks before switching to cloud-only harness.
UPDATE bot_automations a
SET status = 'waiting_device'
FROM bot_runs r
WHERE r.automation_id = a.automation_id
  AND r.executor = 'device'
  AND r.status IN ('queued', 'running', 'waiting_approval')
  AND r.execution_policy = 'device_only'
  AND a.status = 'enabled';

UPDATE bot_messages m
SET status = 'failed',
    content = COALESCE(NULLIF(m.content, ''), '系统已升级为云端统一执行架构，旧端侧运行已结束，请重新发起'),
    updated_at = now()
FROM bot_runs r
WHERE m.message_id = r.assistant_message_id
  AND r.executor = 'device'
  AND r.status IN ('queued', 'running', 'waiting_approval');

UPDATE agent_tasks t
SET status = 'failed',
    error = '系统已升级为云端统一执行架构，旧端侧任务已结束，请重新发起',
    finished_at = COALESCE(finished_at, now()),
    updated_at = now()
WHERE t.status IN ('queued', 'running', 'waiting_approval')
  AND (t.execution = 'device' OR EXISTS (
    SELECT 1 FROM bot_runs r WHERE r.run_id = t.child_run_id AND r.executor = 'device'
  ));

UPDATE bot_runs
SET status = 'failed',
    error = '系统已升级为云端统一执行架构，旧端侧运行已结束，请重新发起',
    finished_at = COALESCE(finished_at, now())
WHERE executor = 'device'
  AND status IN ('queued', 'running', 'waiting_approval');

-- 2. Unified node operations ledger (covers both device:<id> and remote:<id>).
CREATE TABLE node_operations (
  run_id uuid NOT NULL REFERENCES bot_runs(run_id) ON DELETE CASCADE,
  call_id text NOT NULL,
  target text NOT NULL,
  action text NOT NULL,
  status text NOT NULL DEFAULT 'started',
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, call_id)
);
CREATE INDEX node_operations_target_idx ON node_operations(target, created_at DESC);

INSERT INTO node_operations (run_id, call_id, target, action, status, result, created_at)
SELECT ro.run_id, ro.call_id, r.operation_target, ro.action, ro.status, ro.result, ro.created_at
FROM remote_operations ro
JOIN bot_runs r USING (run_id)
ON CONFLICT DO NOTHING;

-- Allow remote_artifacts to represent files registered on any computer node (device:<id> or remote:<id>).
ALTER TABLE remote_artifacts ALTER COLUMN environment_id DROP NOT NULL;
ALTER TABLE remote_artifacts ADD COLUMN target text;
UPDATE remote_artifacts SET target = 'remote:' || environment_id::text WHERE target IS NULL AND environment_id IS NOT NULL;

-- Expand approvals and saved_authorizations for desktop Computer Use authorization.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check CHECK (kind IN ('outside_access', 'browser_access', 'desktop_access'));

ALTER TABLE saved_authorizations DROP CONSTRAINT IF EXISTS saved_authorizations_operation_check;
ALTER TABLE saved_authorizations ADD CONSTRAINT saved_authorizations_operation_check CHECK (operation IN ('read', 'write', 'execute', 'desktop'));

ALTER TABLE saved_authorizations DROP CONSTRAINT IF EXISTS saved_authorizations_resource_type_check;
ALTER TABLE saved_authorizations ADD CONSTRAINT saved_authorizations_resource_type_check CHECK (resource_type IN ('file', 'directory', 'desktop'));

-- 3. Multi-node addressing & provenance columns on runs and tasks.
ALTER TABLE bot_runs ADD COLUMN default_target text;
ALTER TABLE bot_runs ADD COLUMN used_targets jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE bot_runs
SET default_target = operation_target,
    used_targets = CASE
      WHEN operation_target ~ '^(device|remote):[0-9a-f-]{36}$' THEN jsonb_build_array(operation_target)
      ELSE '[]'::jsonb
    END
WHERE default_target IS NULL;

ALTER TABLE agent_tasks ADD COLUMN default_target text;
ALTER TABLE agent_tasks ADD COLUMN used_targets jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE agent_tasks
SET default_target = operation_target,
    used_targets = CASE
      WHEN operation_target ~ '^(device|remote):[0-9a-f-]{36}$' THEN jsonb_build_array(operation_target)
      ELSE '[]'::jsonb
    END
WHERE default_target IS NULL;

-- 4. Migrate standalone CLI bots (cursor / codex) into unified cloud bots with endpoint experience.
ALTER TABLE endpoint_experiences ALTER COLUMN run_id DROP NOT NULL;

INSERT INTO endpoint_experiences (evidence_id, bot_id, run_id, target, capability, path, outcome, evidence)
SELECT gen_random_uuid(),
       b.bot_id,
       NULL,
       'device:' || b.cli_device_id::text,
       'files',
       b.cli_directory,
       'observed',
       jsonb_build_object(
         'source', 'migration_0040_cli_bot',
         'former_runtime', b.runtime,
         'former_profile', b.cli_profile
       )
FROM bots b
WHERE b.runtime IN ('cursor', 'codex')
  AND b.cli_device_id IS NOT NULL
  AND b.cli_directory IS NOT NULL;

UPDATE bots
SET persona = CASE
      WHEN cli_device_id IS NOT NULL AND cli_directory IS NOT NULL THEN
        rtrim(persona) || E'\n\n默认开发电脑与项目目录：device:' || cli_device_id::text || ' 上的 ' || cli_directory ||
        COALESCE('（原 ' || runtime || ' profile: ' || cli_profile || '）', '')
      ELSE persona
    END,
    runtime = 'pi',
    cli_profile = NULL,
    cli_directory = NULL,
    cli_device_id = NULL
WHERE runtime IN ('cursor', 'codex');

ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_runtime_check;
ALTER TABLE bots ADD CONSTRAINT bots_runtime_check CHECK (runtime IN ('pi'));

ALTER TABLE cli_sessions RENAME TO cli_sessions_archive;
