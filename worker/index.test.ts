import { describe, expect, it } from 'vitest';
import { checkPasscode, handleApi } from './index';

const req = (path: string, pass?: string, body?: unknown) =>
  new Request(`http://x${path}`, { method: 'POST', headers: { ...(pass !== undefined ? { 'x-passcode': pass } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

describe('合言葉', () => {
  it('合っていれば通り、違う・無いは401、未設定は500', () => {
    expect(checkPasscode(req('/api/x', 'abc'), { APP_PASSCODE: 'abc' }).ok).toBe(true);
    expect(checkPasscode(req('/api/x', 'abd'), { APP_PASSCODE: 'abc' })).toMatchObject({ ok: false, status: 401 });
    expect(checkPasscode(req('/api/x'), { APP_PASSCODE: 'abc' })).toMatchObject({ ok: false, status: 401 });
    expect(checkPasscode(req('/api/x', 'abc'), {})).toMatchObject({ ok: false, status: 500 });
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
