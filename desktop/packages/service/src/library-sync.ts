import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

export const SYNC_FILE_LIMIT = 10 * 1024 * 1024;
const SKIP = new Set(['.git', 'node_modules', '.DS_Store', '.Trash', '.browser']);
const inside = (root: string, path: string) => path.startsWith(root + sep);

/** Library files created or changed since `since`; files outside the library are never candidates. */
export async function changedSince(root: string, since: number, limit = 100) {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (found.length >= limit) return;
      if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && ((await stat(path).catch(() => null))?.mtimeMs ?? 0) >= since) found.push(path);
    }
  };
  await walk(root);
  return found;
}

export interface MirrorUploader {
  (payload: { slug: string; path: string; content_base64: string }): Promise<void>;
}

/**
 * Keeps one cloud copy of what tools generate in the bot library, authenticated
 * by the device's Ed25519 signature (`POST /device/library/files`) without needing LLM tokens.
 */
export class LibraryMirror {
  private sent = new Map<string, string>();
  private disabled?: string;

  constructor(
    private o: {
      slug: string;
      root: string;
      upload: MirrorUploader;
    },
  ) {}

  async push(files: string[]) {
    const synced: string[] = [];
    const skipped: string[] = [];
    if (this.disabled) return { synced, skipped, error: undefined };
    let error: string | undefined;
    for (const file of [...new Set(files)]) {
      if (!inside(this.o.root, file)) continue;
      const rel = relative(this.o.root, file).split(sep).join('/');
      if (rel.split('/').some((part) => SKIP.has(part))) continue;
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) continue;
      if (info.size > SYNC_FILE_LIMIT) {
        skipped.push(rel);
        continue;
      }
      const version = `${info.mtimeMs}:${info.size}`;
      if (this.sent.get(rel) === version) continue;
      try {
        await this.o.upload({
          slug: this.o.slug,
          path: rel,
          content_base64: (await readFile(file)).toString('base64'),
        });
        this.sent.set(rel, version);
        synced.push(rel);
      } catch (e: any) {
        const status = typeof e?.status === 'number' ? e.status : undefined;
        if (status === 404 || status === 422) {
          this.disabled = e instanceof Error ? e.message : '云端资料库未启用';
          return { synced, skipped, error: undefined };
        }
        error = e instanceof Error ? e.message : String(e);
      }
    }
    return { synced, skipped, error };
  }
}

export function syncNote(result: { synced: string[]; skipped: string[]; error?: string }) {
  const parts = [
    result.synced.length
      ? `已同步到云端资料库：${result.synced.slice(0, 10).join('、')}${result.synced.length > 10 ? ` 等 ${result.synced.length} 个文件` : ''}`
      : '',
    result.skipped.length ? `超过 10MiB 未同步：${result.skipped.slice(0, 5).join('、')}` : '',
    result.error ? `云端资料库同步失败：${result.error}` : '',
  ].filter(Boolean);
  return parts.length ? `（${parts.join('；')}）` : '';
}
