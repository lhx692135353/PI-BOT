import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute } from 'node:path';
import { parseCliLine, runCliProcess } from '../cli-engine.js';
import { cliSearchDirs, resolveCliBin } from '../cli-profiles.js';

export type CodingCliEngine = 'codex' | 'cursor' | 'claude';

function findClaudeBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.PI_BOT_CLAUDE_BIN;
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const runWhich = (name: string) => {
    const res = spawnSync(finder, [name], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...env, [pathKey]: cliSearchDirs(env).join(delimiter) },
    });
    if (res.status !== 0) return undefined;
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
  };
  if (override) {
    return isAbsolute(override) ? (existsSync(override) ? override : undefined) : runWhich(override);
  }
  return runWhich('claude');
}

export function detectCodingCliCapabilities(env: NodeJS.ProcessEnv = process.env): string[] {
  const caps: string[] = [];
  if (resolveCliBin('codex', env)) caps.push('coding-cli:codex');
  if (resolveCliBin('agent', env)) caps.push('coding-cli:cursor');
  if (findClaudeBin(env)) caps.push('coding-cli:claude');
  return caps;
}

function parseClaudeLine(line: string) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return [];
  let event: Record<string, any>;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const out: {
    kind: 'session' | 'text' | 'tool' | 'error';
    id?: string;
    text?: string;
    mode?: 'delta' | 'snapshot' | 'final';
    name?: string;
    state?: 'running' | 'completed' | 'failed';
    summary?: string;
    message?: string;
  }[] = [];
  if (typeof event.session_id === 'string' && event.session_id) {
    out.push({ kind: 'session', id: event.session_id });
  }
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    for (const block of event.message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        out.push({ kind: 'text', text: block.text, mode: 'snapshot' });
      } else if (block?.type === 'tool_use' && block.name) {
        const summary = block.input?.command ?? block.input?.file_path ?? block.input?.pattern;
        out.push({
          kind: 'tool',
          id: String(block.id ?? block.name).slice(0, 80),
          name: String(block.name).slice(0, 80),
          state: 'running',
          summary: summary ? String(summary).slice(0, 300) : undefined,
        });
      }
    }
  } else if (event.type === 'result') {
    if (typeof event.result === 'string') {
      out.push({ kind: 'text', text: event.result, mode: 'final' });
    }
    if (event.is_error) {
      out.push({ kind: 'error', message: String(event.result ?? 'Claude CLI 运行失败').slice(0, 300) });
    }
  }
  return out;
}

async function runClaudeProcess(
  params: { bin: string; directory: string; prompt: string; resume?: string },
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number | null; stderr: string }> {
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (params.resume) args.push('--resume', params.resume);
  args.push(params.prompt);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ code: null, stderr: '' });
    const child = spawn(params.bin, args, {
      cwd: params.directory,
      env: { ...process.env, [pathKey]: cliSearchDirs().join(delimiter) },
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    let stderr = '';
    const stop = () => {
      if (process.platform === 'win32') {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }, 1500).unref();
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        onLine(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.once('error', (err) => {
      signal?.removeEventListener('abort', stop);
      reject(err);
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', stop);
      if (buffer.trim()) onLine(buffer);
      resolve({ code, stderr });
    });
  });
}

/**
 * Invokes locally installed Coding Agent CLIs (`codex`, `cursor`, `claude`) on behalf
 * of the Cloud Agent Harness, streaming live progress back over `/ws/device`.
 */
export async function executeCodingCli(
  params: {
    engine: CodingCliEngine;
    directory: string;
    prompt: string;
    profile?: string;
    resumeSessionId?: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
    onProgress?: (event: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  if (!existsSync(params.directory) || !statSync(params.directory).isDirectory()) {
    throw new Error(`项目目录不存在：${params.directory}`);
  }

  const timeoutMs = Math.min(1800, Math.max(10, params.timeoutSeconds ?? 600)) * 1000;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (params.signal?.aborted) controller.abort();
  else params.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let engineSessionId = params.resumeSessionId;
  let streamed = '';
  let finalText = '';
  let failure = '';

  const handlePiece = (piece: {
    kind: 'session' | 'text' | 'tool' | 'error';
    id?: string;
    text?: string;
    mode?: 'delta' | 'snapshot' | 'final';
    name?: string;
    state?: 'running' | 'completed' | 'failed';
    summary?: string;
    message?: string;
  }) => {
    if (piece.kind === 'session' && piece.id) {
      engineSessionId = piece.id;
    } else if (piece.kind === 'text' && piece.text) {
      if (piece.mode === 'delta') streamed += piece.text;
      else if (piece.mode === 'final') finalText = piece.text;
      else streamed = piece.text;
    } else if (piece.kind === 'tool' && piece.name) {
      params.onProgress?.({
        id: piece.id ?? piece.name,
        name: `${params.engine}:${piece.name}`,
        state: piece.state ?? 'running',
        summary: piece.summary,
      });
    } else if (piece.kind === 'error' && piece.message) {
      failure = piece.message;
    }
  };

  try {
    let result: { code: number | null; stderr: string };
    if (params.engine === 'claude') {
      const bin = findClaudeBin();
      if (!bin) throw new Error('这台电脑未检测到 claude 命令');
      result = await runClaudeProcess(
        {
          bin,
          directory: params.directory,
          prompt: params.prompt,
          resume: params.resumeSessionId,
        },
        (line) => {
          for (const piece of parseClaudeLine(line)) handlePiece(piece);
        },
        controller.signal,
      );
    } else {
      const bin = resolveCliBin(params.engine === 'codex' ? 'codex' : 'agent');
      if (!bin) throw new Error(`这台电脑未检测到 ${params.engine} CLI 命令`);
      result = await runCliProcess(
        {
          runtime: params.engine,
          profile: params.profile ?? 'default',
          directory: params.directory,
          prompt: params.prompt,
          resume: params.resumeSessionId,
        },
        (line) => {
          for (const piece of parseCliLine(params.engine as 'cursor' | 'codex', line)) handlePiece(piece);
        },
        controller.signal,
      );
    }

    if (params.signal?.aborted) throw new Error('CANCELLED');
    if (controller.signal.aborted) throw new Error(`${params.engine} CLI 运行超时`);
    const output = finalText || streamed;
    if (failure || (result.code !== 0 && result.code !== null)) {
      throw new Error((failure || result.stderr || `${params.engine} CLI 运行失败`).slice(0, 400));
    }
    return {
      engine: params.engine,
      directory: params.directory,
      engine_session_id: engineSessionId ?? null,
      status: 'completed',
      output,
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onParentAbort);
  }
}
