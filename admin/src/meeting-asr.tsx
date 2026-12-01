import { useEffect, useState, type FormEvent } from "react";
import { api, type MeetingAsrProvider } from "./api.js";

const NAMES: Record<string, string> = { tencent: "腾讯云" };

export function MeetingAsrPage() {
  const [providers, setProviders] = useState<MeetingAsrProvider[] | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState("");

  useEffect(() => {
    let active = true;
    api.meetingAsr().then(
      (value) => { if (active) setProviders(value.providers); },
      (err) => { if (active) setError(err instanceof Error ? err.message : "加载失败"); },
    );
    return () => { active = false; };
  }, []);

  const submit = (provider: MeetingAsrProvider) => async (event: FormEvent) => {
    event.preventDefault();
    setSaving(provider.provider);
    setError("");
    setStatus("");
    try {
      const key = keys[provider.provider]?.trim();
      const next = await api.saveMeetingAsr({
        provider: provider.provider,
        enabled: provider.enabled,
        app_id: provider.app_id,
        secret_id: provider.secret_id,
        ...(key ? { secret_key: key } : {}),
      });
      setProviders(next.providers);
      setKeys((current) => ({ ...current, [provider.provider]: "" }));
      setStatus(`${NAMES[provider.provider] ?? provider.provider} 已保存`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving("");
    }
  };

  if (!providers) return <p className={error ? "error" : "muted"}>{error || "正在加载会议识别配置…"}</p>;
  return (
    <div style={{ display: "grid", gap: 28, maxWidth: 720 }}>
      <div>
        <h2>会议识别</h2>
        <p className="muted">按提供商保存。启用任意一家后，桌面和手机的加号里才会出现「实时翻译」和「开会」。密钥留空表示保持原值。</p>
      </div>
      {error && <p className="error">{error}</p>}
      {status && <p className="muted">{status}</p>}
      {providers.map((provider) => (
        <form key={provider.provider} className="form" onSubmit={submit(provider)}>
          <h3>{NAMES[provider.provider] ?? provider.provider}</h3>
          <fieldset disabled={saving === provider.provider} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 18 }}>
            <label className="check">
              <input type="checkbox" checked={provider.enabled} onChange={(event) => setProviders(providers.map((item) => item.provider === provider.provider ? { ...item, enabled: event.target.checked } : item))} />
              启用
            </label>
            <label>
              AppId
              <input value={provider.app_id} required={provider.enabled} onChange={(event) => setProviders(providers.map((item) => item.provider === provider.provider ? { ...item, app_id: event.target.value } : item))} />
            </label>
            <label>
              SecretId
              <input value={provider.secret_id} required={provider.enabled} onChange={(event) => setProviders(providers.map((item) => item.provider === provider.provider ? { ...item, secret_id: event.target.value } : item))} />
            </label>
            <label>
              SecretKey{provider.configured ? "（已保存，留空则不变）" : ""}
              <input type="password" autoComplete="new-password" value={keys[provider.provider] ?? ""} required={provider.enabled && !provider.configured} onChange={(event) => setKeys({ ...keys, [provider.provider]: event.target.value })} />
            </label>
            <button type="submit">{saving === provider.provider ? "保存中…" : "保存"}</button>
          </fieldset>
        </form>
      ))}
    </div>
  );
}
