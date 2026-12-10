import { createRoot } from 'react-dom/client';
import { BotEditor } from '../apps/desktop/ui/editor.js';
import { avatarFor } from '@pi-bot/bot-face';
import type { Bot, ModelOption } from '../packages/protocol/src/index.js';

const history: { method: string; input: any }[] = [];
const saved: Bot[] = [];
const models: ModelOption[] = [{ id: 'existing-model', name: 'Existing model', is_default: true }, { id: 'other-model', name: 'Other model', is_default: false }];
window.agent = {
  call: async (method, input: any) => {
    history.push({ method, input });
    return { id: 'saved-bot', ...input };
  },
  subscribe: () => () => {},
  computerName: async () => '',
  defaultServerUrl: async () => '',
  openLibrary: async () => {},
  openExternal: async () => {},
};
const root = createRoot(document.getElementById('root')!);
function render(editing = false, noModels = false) {
  history.length = 0;
  saved.length = 0;
  const bot = editing ? ({
    id: 'existing-bot',
    name: 'Existing bot',
    slug: 'existing-bot',
    persona: 'Keep persona',
    model_id: 'existing-model',
    runtime: 'pi',
    avatar: avatarFor('existing-bot'),
    created_at: new Date().toISOString(),
    last_active_at: new Date().toISOString(),
    latest_run: null,
    pending_approvals: [],
    activity: { running_count: 0, queued_count: 0, summary: null },
  } as unknown as Bot) : undefined;
  root.render(<BotEditor key={`${editing}-${noModels}`} bot={bot} models={noModels ? [] : models} onClose={() => {}} onSaved={bot => saved.push(bot)} />);
}
(window as any).__editorHarness = { history, saved, render };
render();
