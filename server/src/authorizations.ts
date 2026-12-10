import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { fail, type Row, type Tx } from './db.js';
import type { Route } from './routes.js';

export type Access = 'read' | 'write' | 'execute' | 'desktop' | 'legacy';
export interface AuthorizationScope {
  target: string;
  target_label: string;
  platform: string;
  operation: Access;
  resource: string;
  resource_type: 'file' | 'directory' | 'desktop' | 'unknown';
}

export function normalizedResource(resource: string, platform: string, operation?: Access): string | null {
  if (operation === 'desktop' && resource === 'screen') return 'screen';
  const paths = platform === 'win32' ? win32 : posix;
  if (!resource || /[\x00-\x1f]/.test(resource) || !paths.isAbsolute(resource)) return null;
  if (platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(resource) || resource.slice(2).includes(':'))) return null;
  const value = paths.normalize(resource).replace(platform === 'win32' ? /\\$/ : /\/$/, '');
  if (value === paths.parse(value).root.replace(/[\\/]$/, '') || ['/home', '/root', '/Users'].includes(value)) return null;
  return platform === 'win32' ? value.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : value;
}

export function resourceMatches(
  rule: Pick<AuthorizationScope, 'platform' | 'resource' | 'resource_type'> & { operation?: Access },
  resource: string,
): boolean {
  if (rule.operation === 'desktop' && rule.resource_type === 'desktop') {
    return rule.resource === 'screen' && resource === 'screen';
  }
  const root = normalizedResource(rule.resource, rule.platform, rule.operation);
  const value = normalizedResource(resource, rule.platform, rule.operation);
  return (
    !!root &&
    !!value &&
    (value === root ||
      (rule.resource_type === 'directory' &&
        value.startsWith(root + (rule.platform === 'win32' ? '\\' : '/'))))
  );
}

export async function approvalScope(
  tx: Tx,
  run: Row,
  resource: string,
  operation: Access,
  resourceType: AuthorizationScope['resource_type'],
  explicitTarget?: string,
): Promise<AuthorizationScope> {
  const target =
    explicitTarget ??
    (run.device_id ? `device:${run.device_id}` : String(run.default_target ?? run.operation_target ?? 'cloud'));
  const device = target.startsWith('device:') ? await tx.get('devices', target.slice(7)) : null;
  const environment = target.startsWith('remote:') ? await tx.get('remote_environments', target.slice(7)) : null;
  return {
    target,
    target_label: device?.label ?? (environment ? '云端电脑' : '云端'),
    platform: device?.platform ?? 'linux',
    operation,
    resource,
    resource_type: resourceType,
  };
}

export function canRemember(scope: AuthorizationScope | undefined): boolean {
  if (!scope || !/^(device|remote):[0-9a-f-]{36}$/.test(scope.target)) return false;
  if (scope.operation === 'desktop' && scope.resource_type === 'desktop' && scope.resource === 'screen') return true;
  return (
    ['read', 'write', 'execute'].includes(scope.operation) &&
    ['file', 'directory'].includes(scope.resource_type) &&
    !!normalizedResource(scope.resource, scope.platform, scope.operation)
  );
}

export function scopeText(scope: AuthorizationScope | undefined): string {
  if (!scope) return '仅本次任务访问此路径；旧版执行端未提供可保存的权限范围。';
  if (scope.operation === 'desktop') {
    return `当前账号 · ${scope.target_label} · 桌面键鼠操控（Computer Use）。允许查看桌面截图并模拟鼠标和键盘输入；可随时通过桌面悬浮栏或快捷键暂停接管，也可在设置中撤销。`;
  }
  const operation = {
    read: '读取',
    write: '写入或修改',
    execute: '执行命令',
    desktop: '桌面操控',
    legacy: '读写及命令工作目录访问（旧版）',
  }[scope.operation];
  return `当前账号 · ${scope.target_label} · ${operation} · ${scope.resource}${scope.resource_type === 'directory' ? ' 及其子路径' : ''}。${scope.operation === 'read' ? '不包含写入、删除或执行命令。' : scope.operation === 'execute' ? '允许在该目录启动命令；命令可能访问目录以外的文件，这不是文件访问隔离。' : scope.operation === 'write' ? '不包含读取或执行命令。' : '旧版宽泛权限仅本次有效。'}`;
}

export async function authorizationLog(tx: Tx, userId: string, scope: AuthorizationScope, action: string, ids: Row = {}) {
  await tx.insert('authorization_logs', {
    user_id: userId,
    target: scope.target,
    operation: scope.operation,
    resource: scope.resource,
    action,
    ...ids,
  });
}

export async function rememberAuthorization(tx: Tx, approval: Row) {
  const scope = approval.detail.authorization_scope as AuthorizationScope | undefined;
  if (!canRemember(scope)) fail(422, '只能记住明确文件、目录或桌面操控权限；宽泛资源需逐次确认');
  const s = scope!;
  const rule = (await tx.one(
    `INSERT INTO saved_authorizations(authorization_id,user_id,target,target_label,platform,operation,resource,resource_type,source_approval_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT(user_id,target,operation,resource,resource_type) WHERE revoked_at IS NULL DO UPDATE SET target_label=EXCLUDED.target_label RETURNING *`,
    [
      randomUUID(),
      approval.user_id,
      s.target,
      s.target_label,
      s.platform,
      s.operation,
      normalizedResource(s.resource, s.platform, s.operation),
      s.resource_type,
      approval.approval_id,
    ],
  ))!;
  await authorizationLog(tx, approval.user_id, s, 'grant', {
    authorization_id: rule.authorization_id,
    approval_id: approval.approval_id,
    run_id: approval.run_id,
  });
  return rule;
}

/** Invoked immediately before each saved access. No client-side grant cache survives revocation. */
export async function matchAuthorization(
  tx: Tx,
  run: Row,
  resource: string,
  operation: Access,
  explicitTarget?: string,
): Promise<Row | null> {
  if (!['read', 'write', 'execute', 'desktop'].includes(operation) || run.cancel_requested || !['running', 'waiting_approval'].includes(run.status)) {
    return null;
  }
  const scope = await approvalScope(tx, run, resource, operation, operation === 'desktop' ? 'desktop' : 'unknown', explicitTarget);
  if (scope.target.startsWith('device:')) {
    const deviceId = scope.target.slice(7);
    if (!(await tx.one('SELECT 1 FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL', [deviceId, run.user_id]))) {
      return null;
    }
  }
  const rules = await tx.rows(
    `SELECT * FROM saved_authorizations WHERE user_id=$1 AND target=$2 AND operation=$3 AND revoked_at IS NULL ORDER BY length(resource) DESC FOR UPDATE`,
    [run.user_id, scope.target, operation],
  );
  const rule = rules.find((r) => resourceMatches(r as AuthorizationScope, resource));
  if (!rule) return null;
  await tx.rows('UPDATE saved_authorizations SET last_used_at=now() WHERE authorization_id=$1', [rule.authorization_id]);
  await authorizationLog(tx, run.user_id, scope, 'use', { authorization_id: rule.authorization_id, run_id: run.run_id });
  return rule;
}

const ruleOut = (r: Row) => ({
  id: r.authorization_id,
  target: r.target,
  target_label: r.target_label,
  operation: r.operation,
  resource: r.resource,
  resource_type: r.resource_type,
  created_at: r.created_at,
  last_used_at: r.last_used_at,
});

export const authorizationRoutes: Route[] = [
  {
    method: 'GET',
    path: '/authorizations',
    auth: 'actor',
    tag: 'bots',
    summary: '查看当前账号已保存授权',
    handler: async ({ tx, user }) =>
      (await tx.rows('SELECT * FROM saved_authorizations WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC', [user.user_id])).map(ruleOut),
  },
  {
    method: 'GET',
    path: '/authorizations/logs',
    auth: 'actor',
    tag: 'bots',
    summary: '查看最近授权及使用日志',
    handler: async ({ tx, user }) =>
      (await tx.rows('SELECT * FROM authorization_logs WHERE user_id=$1 ORDER BY log_id DESC LIMIT 100', [user.user_id])).map((r) => ({
        id: r.log_id,
        action: r.action,
        target: r.target,
        operation: r.operation,
        resource: r.resource,
        authorization_id: r.authorization_id,
        approval_id: r.approval_id,
        run_id: r.run_id,
        created_at: r.created_at,
      })),
  },
  {
    method: 'DELETE',
    path: '/authorizations/:id',
    auth: 'actor',
    tag: 'bots',
    summary: '撤销当前账号的已保存授权',
    handler: async ({ tx, user, params }) => {
      const rule = await tx.one(
        'UPDATE saved_authorizations SET revoked_at=now() WHERE authorization_id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING *',
        [params.id, user.user_id],
      );
      if (!rule) fail(404, '授权不存在或已撤销');
      await authorizationLog(tx, user.user_id, rule as AuthorizationScope, 'revoke', { authorization_id: rule!.authorization_id });
      await tx.notify({ user_id: user.user_id });
      return { revoked: true };
    },
  },
];
