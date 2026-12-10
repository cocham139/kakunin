import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUSY_RETRY, MODELS, checkPasscode, handleApi } from './api';

const req = (path: string, pass?: string, body?: unknown) =>
  new Request(`http://x${path}`, { method: 'POST', headers: { ...(pass !== undefined ? { 'x-passcode': pass } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

describe('合言葉', () => {
  it('合っていれば通り、違う・無いは401、未設定は500', () => {
    expect(checkPasscode(req('/api/x', 'abc'), { APP_PASSCODE: 'abc' })).toEqual({ ok: true, who: '人1' });
    expect(checkPasscode(req('/api/x', 'abd'), { APP_PASSCODE: 'abc' })).toMatchObject({ ok: false, status: 401 });
    expect(checkPasscode(req('/api/x'), { APP_PASSCODE: 'abc' })).toMatchObject({ ok: false, status: 401 });
    expect(checkPasscode(req('/api/x', 'abc'), {})).toMatchObject({ ok: false, status: 500 });
  });
  it('カンマ区切りで複数の合言葉を登録できる(空の合言葉は通さない)', () => {
    const env = { APP_PASSCODE: 'aaa, bbb ,ccc' };
    expect(checkPasscode(req('/api/x', 'bbb'), env).ok).toBe(true);
    expect(checkPasscode(req('/api/x', 'ccc'), env).ok).toBe(true);
    expect(checkPasscode(req('/api/x', 'ddd'), env)).toMatchObject({ ok: false, status: 401 });
    expect(checkPasscode(req('/api/x', ''), { APP_PASSCODE: 'aaa,' })).toMatchObject({ ok: false, status: 401 });
  });
});

describe('handleApi', () => {
  const env = { APP_PASSCODE: 'abc', GEMINI_API_KEY: 'k' };
  it('/api/check は合言葉で分かれる', async () => {
    expect((await handleApi(req('/api/check', 'abc'), env)).status).toBe(200);
    expect((await handleApi(req('/api/check', 'no'), env)).status).toBe(401);
  });
  it('/api/gemini は合言葉なしだと Gemini を呼ぶ前に止まる', async () => {
    expect((await handleApi(req('/api/gemini', 'no', { prompt: 'p' }), env)).status).toBe(401);
  });
  it('prompt が無ければ400', async () => {
    expect((await handleApi(req('/api/gemini', 'abc', {}), env)).status).toBe(400);
  });
  it('知らない道は404', async () => {
    expect((await handleApi(req('/api/zzz', 'abc'), env)).status).toBe(404);
  });
});

describe('Gemini の混雑(503)', () => {
  const env = { APP_PASSCODE: 'abc', GEMINI_API_KEY: 'k' };
  const body = { prompt: 'p' };
  afterEach(() => vi.restoreAllMocks());
  it('全モデルが503でも、もう一巡して成功すれば結果を返す', async () => {
    BUSY_RETRY.waitMs = 0;
    const spy = vi.spyOn(globalThis, 'fetch');
    spy.mockResolvedValueOnce(new Response('', { status: 503 }));
    spy.mockResolvedValueOnce(new Response('', { status: 503 }));
    spy.mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] }), { status: 200 }));
    const res = await handleApi(req('/api/gemini', 'abc', body), env);
    expect(await res.json()).toEqual({ text: '{"a":1}' });
    expect(String(spy.mock.calls[2][0])).toContain(`models/${MODELS[0]}:`);
  });
  it('ずっと503なら、分かりやすい文言つきの503を返す', async () => {
    BUSY_RETRY.waitMs = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 503 }));
    const res = await handleApi(req('/api/gemini', 'abc', body), env);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain('混み合っています');
  });
});
