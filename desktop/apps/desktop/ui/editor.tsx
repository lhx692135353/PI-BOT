import { avatarFor, SHAPES, spec, type Avatar } from '@pi-bot/bot-face';
import { useState, type FormEvent } from 'react';
import type { Bot, ModelOption } from '../../../packages/protocol/src/index.js';
import { AVATAR_COLORS, colorfulAvatar, PiBot } from './bot-avatar.js';
import { call, errorText } from './bridge.js';
import { armorFor, useSkin } from './skin.js';

export function BotEditor({
  bot,
  models,
  onClose,
  onSaved,
}: {
  bot?: Bot;
  models: ModelOption[];
  onClose(): void;
  onSaved(bot: Bot): void;
}) {
  const skin = useSkin();
  const [name, setName] = useState(bot?.name ?? '');
  const [persona, setPersona] = useState(bot?.persona ?? '');
  const [modelId, setModelId] = useState<string>(bot?.model_id ?? '');
  const [avatar, setAvatar] = useState<Avatar>(() => colorfulAvatar(bot?.avatar ?? avatarFor(crypto.randomUUID())));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const body = {
        name,
        persona,
        ...(bot ? { model_id: modelId || null } : {}),
        avatar,
      };
      onSaved(bot ? await call<Bot>('botUpdate', { id: bot.id, ...body }) : await call<Bot>('botCreate', body));
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal editor" onSubmit={submit}>
        <div className="editor-preview">
          <PiBot botId={bot?.id} avatar={avatar} mood={name ? 'happy' : 'idle'} size={168} followPointer />
          <strong>{name || '新 Bot'}</strong>
          <span className="muted small">
            {skin === 'ironman'
              ? `当前皮肤机甲：${bot ? armorFor(bot.id).name : '创建后按 ID 固定分配'}`
              : `${spec.shapes[avatar.shape].label} · ${spec.colors[avatar.color].label}`}
          </span>
          {skin === 'ironman' && <span className="muted small">下方造型与颜色仍会保存为默认皮肤头像</span>}
          <button
            type="button"
            className="ghost small"
            onClick={() => setAvatar(colorfulAvatar(avatarFor(crypto.randomUUID())))}
          >
            随机换一个
          </button>
        </div>
        <div className="editor-fields">
          <h2>{bot ? '编辑 Bot' : '新建 Bot'}</h2>
          <label>
            名字
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={40}
              placeholder="例如：研究助理"
              autoFocus
            />
          </label>
          <label>
            人设与职责
            <textarea
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              rows={4}
              maxLength={8000}
              placeholder="它负责做什么、用什么风格说话、常用哪台电脑或项目目录……"
            />
          </label>
          {bot && (
            <label>
              模型
              <select value={modelId} onChange={(e) => setModelId(e.target.value)}>
                <option value="">
                  跟随默认{models.find((m) => m.is_default) ? `（${models.find((m) => m.is_default)!.name}）` : ''}
                </option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="field">
            <span>造型</span>
            <div className="shapes">
              {SHAPES.map((shape) => (
                <button
                  type="button"
                  key={shape}
                  className={shape === avatar.shape ? 'picked' : ''}
                  onClick={() => setAvatar({ ...avatar, shape })}
                  title={spec.shapes[shape].label}
                >
                  <PiBot avatar={{ ...avatar, shape }} mood="idle" size={48} paused forceOriginal />
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span>颜色</span>
            <div className="swatches">
              {AVATAR_COLORS.map((color) => (
                <button
                  type="button"
                  key={color}
                  title={spec.colors[color].label}
                  className={color === avatar.color ? 'picked' : ''}
                  style={{
                    background: `linear-gradient(160deg, ${spec.colors[color].light[0]}, ${spec.colors[color].light[1]})`,
                  }}
                  onClick={() => setAvatar({ ...avatar, color })}
                />
              ))}
            </div>
          </div>
          {!bot && (
            <p className="muted small">
              智能体统一运行在云端，账号下的所有电脑节点（含文件、终端、浏览器、桌面操控及本机 Codex / Claude CLI）均可按需调用。
            </p>
          )}
          {error && <p className="error">{error}</p>}
          <footer>
            <button type="button" className="ghost" onClick={onClose}>
              取消
            </button>
            <button className="primary" disabled={!name.trim() || saving}>
              {bot ? '保存' : '创建'}
            </button>
          </footer>
        </div>
      </form>
    </div>
  );
}
