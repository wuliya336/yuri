import { Sse } from 'effect/encoding';
import { resolveCustomProviderURL } from '../../../../web/shared/custom-provider-protocol.js';
import type { tabCompletionSettings } from '../config/settings-store.ts';
import { isPlainObject } from '../sessions/shared.ts';
import type { AutomationPortsData } from './ports.ts';

const codexEndpoint = 'https://chatgpt.com/backend-api/codex/responses';

function resolveTarget(provider: string, wire: string, base: string, codex: boolean, pkg: string) {
  const magpie = provider === 'magpie';
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash) return;
  const root = url.href.replace(/\/+$/, '');
  if (magpie && (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !['http:', 'https:'].includes(url.protocol) || url.pathname.replace(/\/+$/, '') !== '/v1')) return;
  if (!wire) return;
  if ((provider === 'openai' || provider === 'codex') && `${root}/responses` === codexEndpoint) {
    return { endpoint: codexEndpoint, model: wire, kind: 'responses' };
  }
  if (codex) {
    if (magpie) return { endpoint: `${root}/responses`, model: wire, kind: 'responses' };
    if (url.protocol !== 'https:') return;
    if (provider === 'openai' || provider === 'codex') {
      if (root === 'https://api.openai.com' || root === 'https://api.openai.com/v1') {
        return { endpoint: 'https://api.openai.com/v1/responses', model: wire, kind: 'responses' };
      }
    }
    if (provider === 'codex') return { endpoint: `${root}/responses`, model: wire, kind: 'responses' };
    if (!['@opencode/ai/providers/openai-compatible', '@opencode/ai/providers/openai-compatible/responses'].includes(pkg)) return;
    const endpoint = resolveCustomProviderURL(base, '@opencode/ai/providers/openai-compatible/responses')?.requestURL;
    if (endpoint) return { endpoint, model: wire, kind: 'responses' };
    return;
  }
  if (magpie && /^(?:[\w.-]+\/)?(?:group|auto)\/[\w.-]+$/.test(wire)) {
    return { endpoint: `${root}/responses`, model: wire, kind: 'responses' };
  }
  const [vendor, model, extra] = magpie ? wire.split('/') : [provider, wire];
  if (!model || extra !== undefined) return;
  const native = (host: string, path: string, kind: string) => {
    if (!magpie && root !== host && root !== `${host}/v1`) return;
    return { endpoint: magpie ? `${root}/magpie/native/${vendor}${path}` : `${host}${path}`, model, kind };
  };
  if (vendor === 'deepseek' && ['deepseek-flash', 'deepseek-v4-pro'].includes(model)) {
    return native('https://api.deepseek.com', '/beta/completions', 'deepseek');
  }
  if (vendor === 'mistral' && model === 'codestral-latest') {
    return native('https://api.mistral.ai', '/v1/fim/completions', 'mistral');
  }
  if (vendor === 'openai' && /^gpt-[\w.-]+$/.test(model)) {
    return native('https://api.openai.com', '/v1/responses', 'responses');
  }
}

function responseText(body: unknown, kind: string): string {
  if (!isPlainObject(body) || body.error) return '';
  if (kind === 'responses') {
    if (body.status !== 'completed' || !Array.isArray(body.output)) return '';
    const messages = body.output.filter((item: unknown) => !isPlainObject(item) || item.type !== 'reasoning');
    const [message] = messages;
    if (messages.length !== 1 || !isPlainObject(message) || message.type !== 'message' || message.role !== 'assistant' ||
      (message.status && message.status !== 'completed') || !Array.isArray(message.content) || message.content.length !== 1) return '';
    const [part] = message.content;
    return isPlainObject(part) && part.type === 'output_text' && typeof part.text === 'string' ? part.text : '';
  }
  const choice = Array.isArray(body.choices) && body.choices[0];
  if (!isPlainObject(choice) || (choice.finish_reason && choice.finish_reason !== 'stop')) return '';
  if (kind === 'deepseek') return typeof choice.text === 'string' ? choice.text : '';
  return isPlainObject(choice.message) && !choice.message.tool_calls?.length && typeof choice.message.content === 'string'
    ? choice.message.content : '';
}

async function codexText(response: Response, signal: AbortSignal) {
  if (!response.body) return '';
  let text: string | undefined;
  const parser = Sse.makeParser((event) => {
    if (event._tag !== 'Event' || text !== undefined) return;
    if (event.data === '[DONE]' || event.event === 'error') {
      text = '';
      return;
    }
    const frame: unknown = JSON.parse(event.data);
    if (!isPlainObject(frame) || frame.type === 'error' || frame.type === 'response.failed' || frame.type === 'response.incomplete') {
      text = '';
    } else if (frame.type === 'response.completed') {
      text = responseText(frame.response, 'responses');
    }
  }, { maxEventSize: 64 * 1024 });
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let remaining = 256 * 1024;
    let json: string | undefined;
    let sse = false;
    while (!signal.aborted && text === undefined) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) return '';
      const chunk = decoder.decode(value, { stream: true });
      if (!sse && json === undefined && chunk.trimStart().startsWith('{')) json = '';
      if (json !== undefined) json += chunk;
      else {
        sse ||= Boolean(chunk.trim());
        if (parser.feed(chunk)) return '';
      }
    }
    if (signal.aborted) return '';
    return json === undefined ? text ?? '' : responseText(JSON.parse(json + decoder.decode()), 'responses');
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

type PredictionSettings = NonNullable<ReturnType<typeof tabCompletionSettings>>;

export async function modelNextPrompt(ports: AutomationPortsData, session: Record<string, unknown>, directory: string | undefined,
  settings: PredictionSettings, instructions: string, current: () => boolean, accept: (text: string) => boolean) {
  const sessionModel = session.model;
  if (!isPlainObject(sessionModel) || typeof session.id !== 'string' || typeof sessionModel.providerID !== 'string' ||
    typeof sessionModel.id !== 'string' || !sessionModel.id || !sessionModel.providerID) return;
  const { tabCompletionBackend: backend, tabCompletionProviderID: manual, tabCompletionModelID } = settings;
  const providerID = manual || sessionModel.providerID;
  const id = manual ? tabCompletionModelID : sessionModel.id;
  const known = ['deepseek', 'mistral', 'magpie', 'openai', 'codex'].includes(providerID);
  if (backend === 'auto' && !manual && !known) return;
  const client = ports.predictionClient?.();
  if (!client) return;
  const sessionID = session.id;
  const magpie = providerID === 'magpie' && backend !== 'standard';
  const manualAuto = backend === 'auto' && Boolean(manual);
  const nativeTimeout = magpie ? 30_000 : 2500;
  const defaultTimeout = backend === 'auto' && !manual ? 2500 : 6000;
  const signal = AbortSignal.timeout(magpie ? nativeTimeout + (manualAuto ? 6000 : 0) : defaultTimeout);
  const active = () => !signal.aborted && current();
  const complete = async () => {
    const location = directory ? { directory } : undefined;
    const catalog = await client.model.list({ location }, { signal });
    const model = catalog.data.find((entry) => entry.providerID === providerID && entry.id === id && entry.enabled);
    if (!active()) return;
    if (!model) return;
    const codex = backend === 'codex' || providerID === 'codex' ||
      (providerID === 'magpie' && /^(?:[\w.-]+\/)?codex\/[\w.-]+$/.test(model.modelID));
    const resolveNative = async () => {
      if (backend === 'standard' || (backend === 'auto' && !known)) return;
      const { data: provider } = await client.provider.get({ providerID, location }, { signal });
      const base = provider.settings?.baseURL;
      if (provider.id !== providerID || provider.activation === 'disabled' || typeof base !== 'string') return;
      const target = resolveTarget(providerID, model.modelID, base, codex, model.package ?? provider.package);
      if (!target) return;
      const key = provider.settings?.apiKey;
      if ((key === undefined ? providerID !== 'magpie' : typeof key !== 'string' || !key.trim() || key.includes('{')) ||
        Object.keys(provider.headers ?? {}).length || Object.keys(model.headers ?? {}).length ||
        (model.settings?.baseURL !== undefined && model.settings.baseURL !== base) ||
        (model.settings?.apiKey !== undefined && model.settings.apiKey !== key)) {
        if (target.endpoint === codexEndpoint) return 'managed';
        return;
      }
      return { ...target, key };
    };
    const target = await resolveNative().catch(() => undefined);
    if (!active() || (!target && backend !== 'standard' && !manualAuto)) return;
    const { data } = await client.message.list({ sessionID, order: 'desc', limit: 8 }, { signal });
    const turns = data.filter((row) => row.type === 'user' || row.type === 'assistant');
    const latest = turns[0];
    if (latest?.type !== 'assistant' || latest.error || !latest.time.completed || latest.model.providerID !== sessionModel.providerID ||
      latest.model.id !== sessionModel.id || latest.finish !== 'stop') return;
    let previous = turns.find((row) => row.type === 'user');
    if (!previous && active()) {
      const page = await client.message.list({ sessionID, type: 'user', limit: 1, order: 'desc' }, { signal });
      const first = page.data[0];
      if (first?.type !== 'user' || first.time.created > latest.time.created) return;
      previous = first;
    }
    const user = previous?.text.trim().slice(-1200);
    const assistant = latest.content.filter((part) => part.type === 'text').slice(-4).map((part) => part.text.slice(-1800)).join('\n').trim().slice(-1800);
    if (!active()) return;
    if (!user || !assistant) return;
    const input = JSON.stringify({ user, assistant });
    const prompt = `${instructions}\n${input}\nUser: `;
    const valid = (text: string) => !/^(?:user|assistant):/i.test(text) && ![user, assistant, instructions, input].includes(text) && accept(text);
    if (target && target !== 'managed') {
      const stream = target.endpoint === codexEndpoint || (providerID === 'magpie' && codex);
      const request = target.kind === 'responses'
        ? { instructions, store: false, prompt_cache_key: sessionID, ...(stream || codex
            ? { input: [{ role: 'user', content: [{ type: 'input_text', text: input }] }],
                client_metadata: { thread_source: 'composer_predictions' } }
            : { input, max_output_tokens: 128 }) }
        : { prompt, stop: ['\n'], max_tokens: 64 };
      const budget = manualAuto ? AbortSignal.any([signal, AbortSignal.timeout(nativeTimeout)]) : signal;
      const text = await fetch(target.endpoint, {
        method: 'POST', redirect: 'error', signal: budget,
        headers: { 'Content-Type': 'application/json', ...(target.key ? { Authorization: `Bearer ${target.key}` } : {}) },
        body: JSON.stringify({ model: target.model, stream, ...request }),
      }).then(async (result) => {
        if (signal.aborted) return;
        if (!result.ok) return;
        return stream ? codexText(result, budget) : responseText(await result.json(), target.kind);
      }).catch(() => undefined);
      if (!active()) return;
      if (text && valid(text.trim())) return text;
      if (!manualAuto) return;
    }
    const result = await client.experimental.generate.text({ model: { providerID, id }, prompt }, { signal });
    if (!active()) return;
    if (!valid(result.text.trim())) return;
    return result.text;
  };
  const result = await Promise.race([
    complete(),
    new Promise<undefined>((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
  ]);
  return active() ? result : undefined;
}