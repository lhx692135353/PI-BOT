import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
const inside = (root, value) =>
  value === root || value.startsWith(root + path.sep);
export async function realPath(input) {
  let ancestor = input;
  while (!(await fs.lstat(ancestor).catch(() => null))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return path.resolve(
    await fs.realpath(ancestor),
    path.relative(ancestor, input),
  );
}
export async function resolvePath(root, input = ".", approved = []) {
  const full = path.resolve(root, input),
    real = await realPath(full);
  if (![root, ...approved].some((r) => inside(r, real)))
    throw new Error("路径超出资料库，请先申请访问：" + full);
  return real;
}
export function command(command, cwd, timeout, signal, env = process.env) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("操作已取消"));
    const child = spawn("/bin/bash", ["-c", command], {
      cwd,
      env: { ...env, PI_BOT_LIBRARY: cwd },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "",
      timed_out = false;
    const append = (b) => {
      output = (output + b.toString("utf8")).slice(-30000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }, 1500).unref();
    };
    const timer = setTimeout(() => {
      timed_out = true;
      stop();
    }, timeout);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      reject(new Error("命令无法启动"));
    });
    child.once("close", (exit_code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve({ exit_code, timed_out, cancelled: signal.aborted, output });
    });
  });
}
const SKIP = new Set([".git", "node_modules", ".DS_Store", ".Trash"]);
function globRegex(glob) {
  return new RegExp(
    "^" +
      glob
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\/?/g, "\u0000")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\u0000/g, ".*") +
      "$",
  );
}
/** Same limits as the device library search: 5000 files, 1 MiB each, 100 hits. */
export async function searchFiles(dir, args, signal) {
  const pattern = typeof args.pattern === "string" ? args.pattern : "";
  if (!pattern || pattern.length > 500) throw new Error("搜索表达式无效");
  if (signal?.aborted) throw new Error("操作已取消");
  let regex;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const glob = typeof args.glob === "string" ? args.glob.slice(0, 200) : "";
  const filter = glob ? globRegex(glob) : null;
  const hits = [];
  const budget = { files: 5000 };
  const walk = async (current) => {
    if (signal?.aborted) throw new Error("操作已取消");
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (hits.length >= 100) return false;
      if (SKIP.has(entry.name) || budget.files <= 0) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!(await walk(full))) return false;
      } else if (entry.isFile()) {
        budget.files -= 1;
        const rel = path.relative(dir, full).split(path.sep).join("/");
        if (filter && !filter.test(rel) && !filter.test(entry.name)) continue;
        if (regex.test(rel)) hits.push(`${rel}（文件名匹配）`);
        if (hits.length >= 100) return false;
        const info = await fs.stat(full).catch(() => null);
        if (!info || info.size > 1_000_000) continue;
        const buffer = await fs.readFile(full).catch(() => null);
        if (!buffer || buffer.subarray(0, 8000).includes(0)) continue;
        const lines = buffer.toString("utf8").split("\n");
        for (let i = 0; i < lines.length && hits.length < 100; i++) {
          if (regex.test(lines[i]))
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      }
    }
    return hits.length < 100;
  };
  await walk(dir);
  return { matches: hits };
}
