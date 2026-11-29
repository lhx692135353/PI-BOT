import { useEffect, useState, type FormEvent } from "react";
import { api, type MemoryEmbeddingSettings } from "./api.js";

export function MemoryEmbeddingPage() {
  const [form, setForm] = useState<MemoryEmbeddingSettings | null>(null);
  const [key, setKey] = useState("");
  const [dimensionsText, setDimensionsText] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    let active = true;
    api.memoryEmbedding().then(
      (value) => {
        if (!active) return;
        setForm(value);
        setDimensionsText(value.dimensions ? String(value.dimensions) : "");
      },
      (err) => {
        if (active) setError(err instanceof Error ? err.message : "加载失败");
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form) return;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      const dims = dimensionsText.trim() ? Number(dimensionsText.trim()) : null;
      if (dims !== null && (!Number.isInteger(dims) || dims < 64 || dims > 4096)) {
        throw new Error("向量维度需为 64 ~ 4096 的整数，或留空使用模型默认维度");
      }
      const next = await api.saveMemoryEmbedding({
        enabled: form.enabled,
        base_url: form.base_url,
        model: form.model,
        dimensions: dims,
        ...(key.trim() ? { api_key: key.trim() } : {}),
      });
      setForm(next);
      setDimensionsText(next.dimensions ? String(next.dimensions) : "");
      setKey("");
      setStatus("配置已保存；如更换模型或维度，后台将自动增量重建记忆级索引。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setError("");
    setStatus("");
    try {
      const res = await api.testMemoryEmbedding();
      setStatus(`连通正常（维度 ${res.dimensions}，耗时 ${res.latency_ms} ms）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "测试失败");
    } finally {
      setTesting(false);
    }
  };

  if (!form) return <p className={error ? "error" : "muted"}>{error || "正在加载记忆语义检索配置…"}</p>;
  return (
    <form className="form" onSubmit={submit} style={{ maxWidth: 720 }}>
      <h2>记忆语义检索（Embedding）</h2>
      <p className="muted">
        可选增强能力。未配置或关闭时，所有 Bot 的记忆与关联文件均通过内置关键词检索完整可用；开启后仅发送轻量记忆描述与附件元数据，绝不发送任何文件全文，故障时自动退回关键词检索。
      </p>
      <fieldset disabled={saving || testing} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 18 }}>
        <label className="check">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(event) => {
              setForm({ ...form, enabled: event.target.checked });
              setStatus("");
            }}
          />
          启用记忆级语义混合检索（RRF）
        </label>
        <label>
          OpenAI 兼容 Embedding 地址
          <input
            type="url"
            value={form.base_url}
            placeholder="https://api.openai.com/v1"
            required={form.enabled}
            onChange={(event) => {
              setForm({ ...form, base_url: event.target.value });
              setStatus("");
            }}
          />
        </label>
        <label>
          Embedding 模型名称
          <input
            type="text"
            value={form.model}
            placeholder="text-embedding-3-small"
            required={form.enabled}
            onChange={(event) => {
              setForm({ ...form, model: event.target.value });
              setStatus("");
            }}
          />
        </label>
        <label>
          向量维度（可选，留空使用模型默认）
          <input
            type="number"
            min={64}
            max={4096}
            value={dimensionsText}
            placeholder="例如 1536"
            onChange={(event) => {
              setDimensionsText(event.target.value);
              setStatus("");
            }}
          />
        </label>
        <label>
          API Key{form.configured ? "（已配置，留空保持不变）" : ""}
          <input
            type="password"
            autoComplete="off"
            value={key}
            required={form.enabled && !form.configured}
            onChange={(event) => {
              setKey(event.target.value);
              setStatus("");
            }}
          />
        </label>
        <p className="muted small">
          密钥加密保存在服务端。启用后后台 Worker 会异步为各 Bot 的轻量记忆描述建立独立索引，不会扫描目录或解析文档全文。
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {status && <p role="status">{status}</p>}
        <footer style={{ display: "flex", gap: 12 }}>
          <button className="primary" type="submit">
            {saving ? "保存中…" : "保存配置"}
          </button>
          <button type="button" onClick={runTest} disabled={!form.configured || !form.base_url || !form.model}>
            {testing ? "测试中…" : "测试连通性"}
          </button>
        </footer>
      </fieldset>
    </form>
  );
}
