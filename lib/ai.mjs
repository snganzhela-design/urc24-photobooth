// Вызов image-модели: кадр гостя + эталон комбинезона → кадр в комбинезоне.
// QwenCloud использует DashScope. Для существующих настроек доступны Gemini и запасная модель OpenAI.
// AI_PROVIDER=openai — GPT (gpt-image) как основная модель через OpenAI-формат /images/edits.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PROMPT_A, PROMPT_B } from './prompt.mjs';

const env = (k, d) => (process.env[k] ?? d);

export const aiConfig = () => {
  const provider = env('AI_PROVIDER', 'gemini').trim().toLowerCase();
  if (provider === 'lan') {
    const baseUrl = env('LAN_PROCESSOR_URL', '').trim().replace(/\/+$/, '');
    return {
      provider,
      baseUrl,
      apiKey: baseUrl ? env('LAN_PAIR_CODE', '').trim() : '',
      requireTailscale: env('LAN_REQUIRE_TAILSCALE', '') === '1',
      models: ['qwen-image-edit-2511-local'],
      timeoutMs: Number(env('LAN_TIMEOUT_MS', 115000)),
    };
  }
  if (provider === 'qwen') return {
    provider,
    baseUrl: env('QWEN_BASE_URL', 'https://ap-southeast-1.maas.qwencloudapi.com/api/v1').replace(/\/+$/, ''),
    apiKey: env('QWEN_API_KEY', '').trim() || env('DASHSCOPE_API_KEY', '').trim(),
    models: [env('QWEN_MODEL', '').trim() || 'qwen-image-2.1-turbo'],
    timeoutMs: Number(env('QWEN_TIMEOUT_MS', 65000)),
  };
  if (provider === 'openai') return {
    provider,
    baseUrl: env('AI_OPENAI_BASE', 'https://api.proxyapi.ru/v1').replace(/\/+$/, ''),
    openaiBase: env('AI_OPENAI_BASE', 'https://api.proxyapi.ru/v1').replace(/\/+$/, ''),
    apiKey: env('AI_API_KEY', '').trim(),
    models: env('AI_OPENAI_MODELS', 'openai/gpt-image-1-mini').split(',').map((s) => s.trim()).filter(Boolean),
    timeoutMs: Number(env('AI_OPENAI_TIMEOUT_MS', 90000)),
    budgetMs: Number(env('AI_BUDGET_MS', 150000)),
  };
  return {
    provider: 'gemini',
    baseUrl: env('AI_BASE_URL', 'https://api.proxyapi.ru').replace(/\/+$/, ''),
    apiKey: env('AI_API_KEY', ''),
    models: env('AI_MODELS', 'gemini-2.5-flash-image').split(',').map((s) => s.trim()).filter(Boolean),
    fallbackModel: env('AI_FALLBACK', '').trim(), // например openai/gpt-image-1-mini
    openaiBase: env('AI_OPENAI_BASE', 'https://api.proxyapi.ru/v1').replace(/\/+$/, ''),
    timeoutMs: Number(env('AI_TIMEOUT_MS', 45000)),
    budgetMs: Number(env('AI_BUDGET_MS', 100000)),
  };
};

const REFUSAL_REASONS = new Set(['SAFETY', 'IMAGE_SAFETY', 'PROHIBITED_CONTENT', 'RECITATION', 'BLOCKLIST']);

export class AiError extends Error {
  constructor(message, { kind, status, retryable } = {}) {
    super(message);
    this.kind = kind || 'error'; // network | http | refusal | empty
    this.status = status;
    this.retryable = Boolean(retryable);
  }
}

/** Разбор ответа generateContent → {data, mime} либо AiError(refusal/empty). */
export function extractImage(res) {
  const block = res?.promptFeedback?.blockReason;
  if (block && !res?.candidates?.length) {
    throw new AiError(`prompt blocked: ${block}`, { kind: 'refusal' });
  }
  const cand = res?.candidates?.[0];
  const parts = cand?.content?.parts || [];
  const img = parts.find((p) => p.inlineData?.data);
  if (img) return { data: img.inlineData.data, mime: img.inlineData.mimeType || 'image/png' };
  const said = parts.filter((p) => p.text).map((p) => p.text).join(' | ').slice(0, 300);
  if (REFUSAL_REASONS.has(cand?.finishReason) || said) {
    throw new AiError(`no image (${cand?.finishReason || 'text-only'})${said ? `: ${said}` : ''}`, { kind: 'refusal' });
  }
  throw new AiError(`empty response (${cand?.finishReason || 'no candidates'})`, { kind: 'empty', retryable: true });
}

async function postJson(url, headers, body, timeoutMs) {
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new AiError(`network: ${e?.cause?.code || e?.name || e?.message}`, { kind: 'network', retryable: true });
  }
  const text = await r.text();
  if (!r.ok) {
    const retryable = r.status === 429 || r.status >= 500;
    throw new AiError(`http ${r.status}: ${text.slice(0, 300)}`, { kind: 'http', status: r.status, retryable });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AiError(`bad json: ${text.slice(0, 200)}`, { kind: 'http', status: r.status, retryable: true });
  }
}

/** Один вызов Gemini-формата. guest/ref — {data(base64), mime}. */
export async function geminiEdit({ model, guest, ref, prompt, cfg }) {
  const url = `${cfg.baseUrl}/v1beta/models/${model}:generateContent`;
  const body = {
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: guest.mime, data: guest.data } },
        { inlineData: { mimeType: ref.mime, data: ref.data } },
        { text: prompt },
      ],
    }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1' } },
    safetySettings: [
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
    ],
  };
  const res = await postJson(url, { 'x-goog-api-key': cfg.apiKey }, body, cfg.timeoutMs);
  return extractImage(res);
}

/** Запасной путь: OpenAI-формат /images/edits (multipart, две картинки). */
export async function openaiEdit({ model, guest, ref, prompt, cfg }) {
  const fd = new FormData();
  fd.append('model', model);
  fd.append('image[]', new Blob([Buffer.from(guest.data, 'base64')], { type: guest.mime }), 'guest.jpg');
  fd.append('image[]', new Blob([Buffer.from(ref.data, 'base64')], { type: ref.mime }), 'suit.jpg');
  fd.append('prompt', prompt);
  fd.append('size', '1024x1024');
  fd.append('quality', 'medium');
  let r;
  try {
    r = await fetch(`${cfg.openaiBase}/images/edits`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      body: fd,
      signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 90000)),
    });
  } catch (e) {
    throw new AiError(`network: ${e?.cause?.code || e?.name || e?.message}`, { kind: 'network', retryable: true });
  }
  const text = await r.text();
  if (!r.ok) {
    throw new AiError(`http ${r.status}: ${text.slice(0, 300)}`, {
      kind: r.status === 400 ? 'refusal' : 'http', status: r.status, retryable: r.status === 429 || r.status >= 500,
    });
  }
  const json = JSON.parse(text);
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) throw new AiError('openai: no b64_json', { kind: 'empty' });
  return { data: b64, mime: 'image/png' };
}

async function qwenEdit({ model, guest, ref, cfg }) {
  const url = `${cfg.baseUrl}/services/aigc/multimodal-generation/generation`;
  const body = {
    model,
    input: { messages: [{ role: 'user', content: [
      { image: `data:${guest.mime};base64,${guest.data}` },
      { image: `data:${ref.mime};base64,${ref.data}` },
      { text: PROMPT_A },
    ] }] },
    parameters: { response_format: 'b64_json', n: 1, size: '1024*1024', prompt_extend: false, watermark: false },
  };
  let response;
  let result;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    result = await response.json().catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
  } catch (error) {
    throw new AiError(`Qwen: ${error?.cause?.code || error.name}`, { kind: 'network' });
  }
  if (!response.ok || result?.code) {
    const code = /^[a-z0-9._-]{1,80}$/i.test(result?.code || '') ? ` (${result.code})` : '';
    throw new AiError(`Qwen: HTTP ${response.status}${code}`, { kind: 'http', status: response.status });
  }
  const fields = result?.output?.choices?.[0]?.message?.content || [];
  const image = fields.find((part) => typeof part.image === 'string')?.image;
  const parsed = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(image || '');
  if (!parsed) throw new AiError('Qwen: нет изображения в ответе', { kind: 'empty' });
  return { mime: parsed[1], data: parsed[2] };
}

async function lanEdit({ guest, cfg }) {
  if (cfg.requireTailscale) {
    const installed = join(env('ProgramFiles', 'C:\\Program Files'), 'Tailscale', 'tailscale.exe');
    const cli = existsSync(installed) ? installed : 'tailscale.exe';
    const address = new URL(cfg.baseUrl).hostname;
    try {
      const { stdout } = await promisify(execFile)(cli, ['status', '--json'], { timeout: 2500, windowsHide: true });
      const status = JSON.parse(stdout);
      const knownPeer = Object.values(status.Peer || {}).some((peer) => peer.TailscaleIPs?.includes(address));
      if (status.BackendState !== 'Running' || !knownPeer) throw new Error('tailnet disconnected');
    } catch {
      throw new AiError('Проверьте, что оба ноутбука подключены к одной сети Tailscale', { kind: 'network' });
    }
  }
  let response;
  let image;
  try {
    response = await fetch(`${cfg.baseUrl}/edit`, {
      method: 'POST',
      headers: { 'content-type': guest.mime, authorization: `Bearer ${cfg.apiKey}` },
      body: Buffer.from(guest.data, 'base64'),
      redirect: 'error',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (response.ok && response.headers.get('content-type')?.startsWith('image/png')) {
      image = await response.arrayBuffer();
    }
  } catch (error) {
    throw new AiError(`Ноутбук обработки: ${error?.cause?.code || error.name}`, { kind: 'network' });
  }
  if (!response.ok) throw new AiError(`Ноутбук обработки: HTTP ${response.status}`, { kind: 'http', status: response.status });
  if (!image?.byteLength) throw new AiError('Ноутбук обработки не вернул PNG', { kind: 'empty' });
  return { mime: 'image/png', data: Buffer.from(image).toString('base64') };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Полный сценарий с бюджетом времени: по каждой модели — попытка A, на сеть/5xx/429 один повтор,
 * на отказ — один повтор с промтом B; затем запасная OpenAI-модель.
 * Возвращает {ok, model, mime, data, ms, attempts[]} — при ok:false данные нет, attempts объясняет почему.
 */
export async function generateSuit({ guestPath, refPath, cfg = aiConfig(), models, log = () => {} }) {
  const started = Date.now();
  if (!cfg.apiKey) return { ok: false, ms: 0, attempts: [] };
  const guest = { data: (await readFile(guestPath)).toString('base64'), mime: 'image/jpeg' };
  const ref = cfg.provider === 'lan' ? null : { data: (await readFile(refPath)).toString('base64'), mime: 'image/jpeg' };
  const attempts = [];

  const tryCall = async (label, fn) => {
    const t0 = Date.now();
    try {
      const out = await fn();
      attempts.push({ label, ok: true, ms: Date.now() - t0 });
      log('ai.ok', { label, ms: Date.now() - t0 });
      return out;
    } catch (e) {
      const err = e instanceof AiError ? e : new AiError(String(e?.message || e), { kind: 'error' });
      attempts.push({ label, ok: false, ms: Date.now() - t0, kind: err.kind, status: err.status, error: err.message.slice(0, 300) });
      log('ai.fail', { label, kind: err.kind, status: err.status, error: err.message.slice(0, 300) });
      return err;
    }
  };

  if (cfg.provider === 'qwen' || cfg.provider === 'lan') {
    const [model] = cfg.models;
    const out = await tryCall(model, () => cfg.provider === 'lan' ? lanEdit({ guest, cfg }) : qwenEdit({ model, guest, ref, cfg }));
    const ms = Date.now() - started;
    if (!(out instanceof AiError)) return { ok: true, model, ...out, ms, attempts };
    return { ok: false, fatal: [401, 402, 403].includes(out.status), ms, attempts };
  }

  if (cfg.provider === 'openai') {
    const timeLeft = () => cfg.budgetMs - (Date.now() - started);
    for (const model of cfg.models) {
      if (timeLeft() < 30000) break;
      let out = await tryCall(`${model}/A`, () => openaiEdit({ model, guest, ref, prompt: PROMPT_A, cfg }));
      if (out instanceof AiError && out.retryable && timeLeft() > cfg.timeoutMs) {
        await sleep(2000);
        out = await tryCall(`${model}/A-retry`, () => openaiEdit({ model, guest, ref, prompt: PROMPT_A, cfg }));
      }
      if (out instanceof AiError && out.kind === 'refusal' && timeLeft() > cfg.timeoutMs) {
        out = await tryCall(`${model}/B`, () => openaiEdit({ model, guest, ref, prompt: PROMPT_B, cfg }));
      }
      if (out instanceof AiError && [401, 402, 403].includes(out.status)) {
        return { ok: false, fatal: true, ms: Date.now() - started, attempts };
      }
      if (!(out instanceof AiError)) return { ok: true, model, ...out, ms: Date.now() - started, attempts };
    }
    return { ok: false, ms: Date.now() - started, attempts };
  }

  const timeLeft = () => cfg.budgetMs - (Date.now() - started);
  const list = models || cfg.models;
  for (const model of list) {
    if (timeLeft() < cfg.timeoutMs / 2) break;
    let out = await tryCall(`${model}/A`, () => geminiEdit({ model, guest, ref, prompt: PROMPT_A, cfg }));
    if (out instanceof AiError && out.retryable && timeLeft() > cfg.timeoutMs) {
      await sleep(2000);
      out = await tryCall(`${model}/A-retry`, () => geminiEdit({ model, guest, ref, prompt: PROMPT_A, cfg }));
    }
    if (out instanceof AiError && out.kind === 'refusal' && timeLeft() > cfg.timeoutMs) {
      out = await tryCall(`${model}/B`, () => geminiEdit({ model, guest, ref, prompt: PROMPT_B, cfg }));
    }
    if (out instanceof AiError && (out.status === 401 || out.status === 402 || out.status === 403)) {
      return { ok: false, fatal: true, ms: Date.now() - started, attempts };
    }
    if (!(out instanceof AiError)) return { ok: true, model, ...out, ms: Date.now() - started, attempts };
  }

  if (cfg.fallbackModel && timeLeft() > 30000) {
    const out = await tryCall(`${cfg.fallbackModel}/A`, () =>
      openaiEdit({ model: cfg.fallbackModel, guest, ref, prompt: PROMPT_A, cfg }));
    if (!(out instanceof AiError)) return { ok: true, model: cfg.fallbackModel, ...out, ms: Date.now() - started, attempts };
  }
  return { ok: false, ms: Date.now() - started, attempts };
}

/** Утилита: записать результат generateSuit в файл (png/jpg по mime). */
export async function saveResult(result, pathNoExt) {
  const ext = result.mime?.includes('jpeg') ? '.jpg' : result.mime?.includes('webp') ? '.webp' : '.png';
  const p = pathNoExt + ext;
  await writeFile(p, Buffer.from(result.data, 'base64'));
  return p;
}
