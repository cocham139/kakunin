// 伝票の写真・文字を Gemini に読ませるサーバー側の窓口。
// キー(GEMINI_API_KEY)と合言葉(APP_PASSCODE)は秘密として保管し、画面側には出さない。
// BANWARI 本体と違い、ログイン(Supabase)は使わず、合言葉(x-passcode ヘッダー)だけで確かめる。1分20回まで(全員で共有)。
// 更新履歴: サーバーが見える操作(合言葉の確認・AI読み取り・その失敗や混雑)だけを D1(DB)に残す。
// 人は APP_PASSCODE の並び順の番号(人1・人2…)で表し、合言葉そのもの・伝票の中身・写真は残さない。90日で消す。

export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

// D1 のうち、ここで使う分だけ(テストでは node:sqlite で代わりを作る)
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}
export interface D1Like {
  prepare(sql: string): D1Statement;
}
export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  ASSETS?: AssetFetcher;
  GEMINI_API_KEY?: string;
  APP_PASSCODE?: string;
  DB?: D1Like;
}

export const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
// 混雑(503)で全モデルが断られたときの、待ってもう一巡する回数と待ち時間(テストでは待ち時間を0にする)
export const BUSY_RETRY = { rounds: 2, waitMs: 1500 };
export const MODEL_TIMEOUT_MS = 25_000;
export const MAX_PROMPT_CHARS = 20_000;
const RETRY_STATUSES = [404, 503, 504, 524];
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX = 20;
export const MAX_IMAGE_BASE64_CHARS = 10_000_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export type AuthResult = { ok: true; who: string } | { ok: false; status: 401 | 500; error: string };

// 長さが違っても時間が変わらない比較(合言葉の推測よけ)
function safeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export function checkPasscode(request: Request, env: Pick<Env, 'APP_PASSCODE'>): AuthResult {
  if (!env.APP_PASSCODE) return { ok: false, status: 500, error: 'APP_PASSCODE(合言葉)が未登録です' };
  const given = request.headers.get('x-passcode') ?? '';
  // APP_PASSCODE はカンマ区切りで複数登録できる(人ごとに合言葉を分けて、1人だけ止められる)。
  // 何番目の合言葉かで「人1」「人2」と呼ぶ。空の欄も数えるので、止めたい人の合言葉を消して欄を空けておけば、ほかの人の番号は変わらない。
  let found = -1;
  env.APP_PASSCODE.split(',').forEach((raw, i) => {
    const p = raw.trim();
    if (p && safeEqual(given, p) && found < 0) found = i;
  });
  if (found < 0 || !given) return { ok: false, status: 401, error: '合言葉が違います' };
  return { ok: true, who: `人${found + 1}` };
}

export const LOG_KEEP_DAYS = 90;
export const LOG_MAX_ROWS = 1000;
const DAY_MS = 86_400_000;
const keepFrom = (now: number) => now - LOG_KEEP_DAYS * DAY_MS;

// 更新履歴に1行足す。記録に失敗しても、読み取りそのものは止めない。
export async function writeLog(env: Pick<Env, 'DB'>, who: string, action: string, detail = '', now = Date.now()): Promise<void> {
  if (!env.DB) return;
  try {
    await env.DB.prepare('INSERT INTO activity_log (at, who, action, detail) VALUES (?, ?, ?, ?)').bind(now, who, action, detail).run();
  } catch {
    // 記録できなくても続ける
  }
}

// 90日を過ぎた行を消す(誰かが入るたびに実行する。定期実行の枠を使わないため)
export async function purgeOldLogs(env: Pick<Env, 'DB'>, now = Date.now()): Promise<void> {
  if (!env.DB) return;
  try {
    await env.DB.prepare('DELETE FROM activity_log WHERE at < ?').bind(keepFrom(now)).run();
  } catch {
    // 消せなくても、表示では90日より前を出さない
  }
}

// 日本時間の YYYY-MM-DD を、その日の0時(ミリ秒)にする
const jstDayStart = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T00:00:00+09:00`) : NaN);

export interface LogRow {
  at: number;
  who: string;
  action: string;
  detail: string;
}

// GET /api/log?who=人1&from=2026-12-01&to=2026-12-10  新しい順。from/to は日本時間の日付(to の日も含む)
export async function listLogs(request: Request, env: Env, now = Date.now()): Promise<Response> {
  if (!env.DB) return json({ error: '更新履歴の置き場(D1)が設定されていません' }, 500);
  const q = new URL(request.url).searchParams;
  const from = jstDayStart(q.get('from') ?? '');
  const to = jstDayStart(q.get('to') ?? '');
  const lower = Math.max(keepFrom(now), Number.isNaN(from) ? 0 : from);
  const upper = Number.isNaN(to) ? Number.MAX_SAFE_INTEGER : to + DAY_MS;
  const who = q.get('who') ?? '';
  try {
    const where = `at >= ? AND at < ?${who ? ' AND who = ?' : ''}`;
    const { results } = await env.DB.prepare(`SELECT at, who, action, detail FROM activity_log WHERE ${where} ORDER BY at DESC, id DESC LIMIT ?`)
      .bind(lower, upper, ...(who ? [who] : []), LOG_MAX_ROWS + 1)
      .all<LogRow>();
    const people = (await env.DB.prepare('SELECT DISTINCT who FROM activity_log WHERE at >= ?').bind(keepFrom(now)).all<{ who: string }>()).results
      .map((r) => r.who)
      .sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));
    return json({ rows: results.slice(0, LOG_MAX_ROWS), more: results.length > LOG_MAX_ROWS, people, keepDays: LOG_KEEP_DAYS });
  } catch {
    return json({ error: '更新履歴を読めませんでした(D1 の準備が済んでいないかもしれません)' }, 500);
  }
}

// 簡易レート制限(Worker の各インスタンスごと。厳密ではなく、連打よけ)。
const hits = new Map<string, number[]>();
export function checkRateLimit(key: string, now = Date.now()): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  return true;
}
export function resetRateLimit() {
  hits.clear();
}

// 更新履歴に残す操作の名前
export const ACTIONS = { login: 'ログイン', read: 'AI読み取り', busy: 'AI混雑', failed: '読み取り失敗' } as const;
type Log = (action: string, detail?: string) => Promise<void>;

// POST /api/gemini  { prompt: string, image: base64, mimeType: string, schema?: object }
// log を渡すと、合言葉が通ったあとの結果(成功・失敗・混雑)を1回ごとに記録する。
export async function callGemini(request: Request, env: Env, log: Log = async () => undefined): Promise<Response> {
  if (!env.GEMINI_API_KEY) return json({ error: 'GEMINI_API_KEY が未登録です' }, 500);
  const auth = checkPasscode(request, env);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const finish = async (res: Response, action: string, detail = '') => {
    await log(action, detail);
    return res;
  };
  if (!checkRateLimit('shared')) return finish(json({ error: '短時間に呼びすぎです。少し待ってください' }, 429), ACTIONS.failed, '短時間に呼びすぎ');
  let body: { prompt?: string; image?: string; mimeType?: string; schema?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return finish(json({ error: '送られた内容を読めません' }, 400), ACTIONS.failed, '送った内容を読めない');
  }
  const kind = body.image ? '写真' : '文字';
  // image は省略できる(文字だけの読み取り)。付けるときは mimeType も必要。
  if (!body.prompt || (body.image && !body.mimeType)) return finish(json({ error: 'prompt が必要です(image を付けるときは mimeType も)' }, 400), ACTIONS.failed, `${kind}・送った内容の不足`);
  if (body.image && body.image.length > MAX_IMAGE_BASE64_CHARS) return finish(json({ error: '画像が大きすぎます' }, 413), ACTIONS.failed, `${kind}・大きすぎる`);
  if (body.prompt.length > MAX_PROMPT_CHARS) return finish(json({ error: '文章が長すぎます' }, 413), ACTIONS.failed, `${kind}・長すぎる`);
  const payloadFor = (model: string) =>
    JSON.stringify({
      contents: [{ parts: [{ text: body.prompt }, ...(body.image ? [{ inline_data: { mime_type: body.mimeType, data: body.image } }] : [])] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        ...(body.schema ? { responseSchema: body.schema } : {}),
        // 3.8 は長考しやすいので、考える量を減らす
        ...(model === 'gemini-3.8-flash' ? { thinkingConfig: { thinkingLevel: 'low' } } : {}),
      },
    });
  // 404(廃止)・503/504/524(混雑・時間切れ)・通信の時間切れのときは、次のモデルを試す。
  // 混雑(503)で全モデルが断られたら、少し待ってもう一巡する(全部だめなら最後のエラーを返す)。
  let res: Response | null = null;
  let lastError = '';
  for (let round = 0; round < BUSY_RETRY.rounds; round++) {
    if (round > 0) await new Promise((r) => setTimeout(r, BUSY_RETRY.waitMs));
    let sawBusy = false;
    for (const model of MODELS) {
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
          body: payloadFor(model),
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
        });
      } catch (e) {
        res = null;
        lastError = `${model}: ${e instanceof Error ? e.name : '通信エラー'}(時間切れ)`;
        continue;
      }
      if (res.status === 503) sawBusy = true;
      if (!RETRY_STATUSES.includes(res.status)) break;
    }
    // 成功・503以外のエラー・時間切れだけのときは、もう一巡しない(時間がかかりすぎるため)
    if (!sawBusy || !res || !RETRY_STATUSES.includes(res.status)) break;
  }
  if (!res) return finish(json({ error: 'Gemini が時間内に答えませんでした', detail: lastError }, 504), ACTIONS.failed, `${kind}・時間切れ`);
  if (res.status === 503) return finish(json({ error: 'AI（Gemini）が混み合っています。少し待って、もう一度試してください', detail: (await res.text()).slice(0, 500) }, 503), ACTIONS.busy, kind);
  if (res.status === 429) return finish(json({ error: 'AI（Gemini）の無料枠の上限に達しました。しばらく待ってから、もう一度試してください', detail: (await res.text()).slice(0, 500) }, 429), ACTIONS.failed, `${kind}・AIの無料枠の上限`);
  if (!res.ok) return finish(json({ error: `Gemini がエラーを返しました (${res.status})`, detail: (await res.text()).slice(0, 500) }, 502), ACTIONS.failed, `${kind}・AIのエラー(${res.status})`);
  const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  return finish(json({ text }), ACTIONS.read, kind);
}

// /api/* だけを受け持つ(開発サーバーからも使う)。ctx があれば、記録の書き込みは返事のあとに回す。
export async function handleApi(request: Request, env: Env, ctx?: WaitUntil): Promise<Response> {
  const url = new URL(request.url);
  const later = async (p: Promise<void>) => (ctx ? ctx.waitUntil(p) : await p);
  if (url.pathname === '/api/check' && request.method === 'POST') {
    const auth = checkPasscode(request, env);
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    await later(writeLog(env, auth.who, ACTIONS.login).then(() => purgeOldLogs(env)));
    return json({ ok: true, keySet: Boolean(env.GEMINI_API_KEY), who: auth.who, logReady: Boolean(env.DB) });
  }
  if (url.pathname === '/api/gemini' && request.method === 'POST') {
    const auth = checkPasscode(request, env);
    return callGemini(request, env, (action, detail) => (auth.ok ? later(writeLog(env, auth.who, action, detail)) : Promise.resolve()));
  }
  if (url.pathname === '/api/log' && request.method === 'GET') {
    const auth = checkPasscode(request, env);
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    return listLogs(request, env);
  }
  return json({ error: 'not found' }, 404);
}
