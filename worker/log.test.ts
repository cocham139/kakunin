/// <reference types="node" />  // テストだけ node:sqlite を使う
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUSY_RETRY, LOG_KEEP_DAYS, checkPasscode, handleApi, listLogs, purgeOldLogs, resetRateLimit, writeLog, type D1Like, type D1Statement, type LogRow } from './api';

// D1 の代わり(node:sqlite に migrations の SQL をそのまま流す)
function fakeD1(): D1Like & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(readFileSync(new URL('../migrations/0001_activity_log.sql', import.meta.url), 'utf8'));
  const stmt = (sql: string, values: unknown[] = []): D1Statement => ({
    bind: (...v) => stmt(sql, v),
    run: async () => raw.prepare(sql).run(...(values as never[])),
    all: async <T,>() => ({ results: raw.prepare(sql).all(...(values as never[])) as T[] }),
  });
  return { raw, prepare: (sql) => stmt(sql) };
}

const PASS = 'aaa,bbb,,ddd';
const req = (path: string, pass?: string, body?: unknown, method = 'POST') =>
  new Request(`http://x${path}`, {
    method,
    headers: { ...(pass !== undefined ? { 'x-passcode': pass } : {}), 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
const allRows = (db: ReturnType<typeof fakeD1>) => db.raw.prepare('SELECT * FROM activity_log ORDER BY id').all() as unknown as (LogRow & { id: number })[];
const ok = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"slips":[]}' }] } }] }), { status: 200 });

describe('表示名(人1・人2…)', () => {
  it('APP_PASSCODE の並び順の番号になる。空の欄も数えるので、途中を空けても後ろの番号は変わらない', () => {
    expect(checkPasscode(req('/', 'aaa'), { APP_PASSCODE: PASS })).toEqual({ ok: true, who: '人1' });
    expect(checkPasscode(req('/', 'bbb'), { APP_PASSCODE: PASS })).toEqual({ ok: true, who: '人2' });
    expect(checkPasscode(req('/', 'ddd'), { APP_PASSCODE: PASS })).toEqual({ ok: true, who: '人4' });
    expect(checkPasscode(req('/', ''), { APP_PASSCODE: PASS }).ok).toBe(false);
  });
});

describe('更新履歴の記録', () => {
  let db: ReturnType<typeof fakeD1>;
  beforeEach(() => {
    db = fakeD1();
    resetRateLimit();
    BUSY_RETRY.waitMs = 0;
  });
  afterEach(() => vi.restoreAllMocks());
  const env = () => ({ APP_PASSCODE: PASS, GEMINI_API_KEY: 'k', DB: db });

  it('合言葉の確認が通るとログインを残し、合言葉そのものは残さない。違う合言葉は残さない', async () => {
    const res = await handleApi(req('/api/check', 'bbb'), env());
    expect(await res.json()).toMatchObject({ ok: true, who: '人2', logReady: true });
    await handleApi(req('/api/check', 'zzz'), env());
    const rows = allRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ who: '人2', action: 'ログイン', detail: '' });
    expect(JSON.stringify(rows)).not.toContain('bbb');
  });

  it('AI読み取り1回ごとに、写真か文字かだけを残す(中身は残さない)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await handleApi(req('/api/gemini', 'aaa', { prompt: '田中 太郎 の伝票', image: 'AAAA', mimeType: 'image/jpeg' }), env());
    await handleApi(req('/api/gemini', 'ddd', { prompt: 'LINEの報告 佐藤' }), env());
    const rows = allRows(db);
    expect(rows.map((r) => [r.who, r.action, r.detail])).toEqual([['人1', 'AI読み取り', '写真'], ['人4', 'AI読み取り', '文字']]);
    expect(JSON.stringify(rows)).not.toMatch(/田中|佐藤|AAAA/);
  });

  it('混雑(503)と失敗(時間切れ・Gemini のエラー・送信内容の不足)を残す。合言葉が違えば何も残さない', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    spy.mockImplementation(async () => new Response('{}', { status: 503 }));
    await handleApi(req('/api/gemini', 'aaa', { prompt: 'p' }), env());
    spy.mockImplementation(async () => { throw new DOMException('t', 'TimeoutError'); });
    await handleApi(req('/api/gemini', 'aaa', { prompt: 'p', image: 'x', mimeType: 'image/png' }), env());
    spy.mockImplementation(async () => new Response('{}', { status: 400 }));
    await handleApi(req('/api/gemini', 'bbb', { prompt: 'p' }), env());
    await handleApi(req('/api/gemini', 'bbb', {}), env());
    await handleApi(req('/api/gemini', 'nope', { prompt: 'p' }), env());
    expect(allRows(db).map((r) => [r.who, r.action, r.detail])).toEqual([
      ['人1', 'AI混雑', '文字'],
      ['人1', '読み取り失敗', '写真・時間切れ'],
      ['人2', '読み取り失敗', '文字・AIのエラー(400)'],
      ['人2', '読み取り失敗', '文字・送った内容の不足'],
    ]);
  });

  it('記録の置き場(DB)が無くても、読み取りはふつうに動く', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    const res = await handleApi(req('/api/gemini', 'aaa', { prompt: 'p' }), { APP_PASSCODE: PASS, GEMINI_API_KEY: 'k' });
    expect(res.status).toBe(200);
    expect(await (await handleApi(req('/api/check', 'aaa'), { APP_PASSCODE: PASS })).json()).toMatchObject({ who: '人1', logReady: false });
  });

  it('記録の書き込みに失敗しても、読み取りの返事は変わらない', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    db.raw.exec('DROP TABLE activity_log');
    const res = await handleApi(req('/api/gemini', 'aaa', { prompt: 'p' }), env());
    expect(res.status).toBe(200);
  });

  it('ctx があれば、書き込みは waitUntil に回す', async () => {
    const waits: Promise<unknown>[] = [];
    await handleApi(req('/api/check', 'aaa'), env(), { waitUntil: (p) => waits.push(p) });
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    expect(allRows(db)).toHaveLength(1);
  });
});

describe('更新履歴の表示と自動削除', () => {
  const DAY = 86_400_000;
  const now = Date.parse('2026-12-10T12:00:00+09:00');
  let db: ReturnType<typeof fakeD1>;
  beforeEach(async () => {
    db = fakeD1();
    await writeLog({ DB: db }, '人1', 'ログイン', '', Date.parse('2026-12-01T00:00:00+09:00'));
    await writeLog({ DB: db }, '人2', 'AI読み取り', '写真', Date.parse('2026-12-05T23:59:00+09:00'));
    await writeLog({ DB: db }, '人10', 'AI読み取り', '文字', Date.parse('2026-12-06T00:00:00+09:00'));
    await writeLog({ DB: db }, '人1', 'AI混雑', '写真', Date.parse('2026-12-10T09:00:00+09:00'));
    await writeLog({ DB: db }, '人3', 'ログイン', '', now - (LOG_KEEP_DAYS + 1) * DAY); // 90日より前
  });
  const get = async (q: string) => (await (await listLogs(req(`/api/log?${q}`, 'aaa', undefined, 'GET'), { DB: db }, now)).json()) as { rows: LogRow[]; people: string[]; more: boolean };

  it('新しい順に全員分を返し、90日より前は出さない。表示名の一覧は番号順', async () => {
    const r = await get('');
    expect(r.rows.map((x) => x.who)).toEqual(['人1', '人10', '人2', '人1']);
    expect(r.people).toEqual(['人1', '人2', '人10']);
    expect(r.more).toBe(false);
  });

  it('表示名と期間(日本時間の日付。まで の日も含む)で絞れる', async () => {
    expect((await get('who=人1')).rows.map((x) => x.action)).toEqual(['AI混雑', 'ログイン']);
    expect((await get('from=2026-12-02&to=2026-12-05')).rows.map((x) => x.who)).toEqual(['人2']);
    expect((await get('from=2026-12-06')).rows.map((x) => x.who)).toEqual(['人1', '人10']);
    expect((await get('who=人1&to=2026-12-09')).rows.map((x) => x.action)).toEqual(['ログイン']);
  });

  it('90日を過ぎた行は、消す処理で表からも消える', async () => {
    await purgeOldLogs({ DB: db }, now);
    expect((db.raw.prepare('SELECT who FROM activity_log').all() as { who: string }[]).map((r) => r.who)).not.toContain('人3');
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM activity_log').get()).toEqual({ n: 4 });
  });

  it('/api/log は合言葉が要る。DB が無いと分かる文言で500', async () => {
    const env = { APP_PASSCODE: PASS, DB: db };
    expect((await handleApi(req('/api/log', 'zzz', undefined, 'GET'), env)).status).toBe(401);
    expect((await handleApi(req('/api/log', 'aaa', undefined, 'GET'), env)).status).toBe(200);
    const res = await handleApi(req('/api/log', 'aaa', undefined, 'GET'), { APP_PASSCODE: PASS });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain('D1');
  });
});
