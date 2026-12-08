// 伝票の写真・文字を Gemini に読ませるサーバー側の窓口。
// キー(GEMINI_API_KEY)と合言葉(APP_PASSCODE)は秘密として保管し、画面側には出さない。
// BANWARI 本体と違い、ログイン(Supabase)は使わず、合言葉(x-passcode ヘッダー)だけで確かめる。1分20回まで(全員で共有)。

export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS?: AssetFetcher;
  GEMINI_API_KEY?: string;
  APP_PASSCODE?: string;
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

export type AuthResult = { ok: true } | { ok: false; status: 401 | 500; error: string };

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
  // APP_PASSCODE はカンマ区切りで複数登録できる(人ごとに合言葉を分けて、1人だけ止められる)
  const ok = env.APP_PASSCODE.split(',').map((p) => p.trim()).filter(Boolean).reduce((acc, p) => safeEqual(given, p) || acc, false);
  if (!ok || !given) return { ok: false, status: 401, error: '合言葉が違います' };
  return { ok: true };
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

// POST /api/gemini  { prompt: string, image: base64, mimeType: string, schema?: object }
export async function callGemini(request: Request, env: Env): Promise<Response> {
  if (!env.GEMINI_API_KEY) return json({ error: 'GEMINI_API_KEY が未登録です' }, 500);
  const auth = checkPasscode(request, env);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  if (!checkRateLimit('shared')) return json({ error: '短時間に呼びすぎです。少し待ってください' }, 429);
  let body: { prompt?: string; image?: string; mimeType?: string; schema?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: '送られた内容を読めません' }, 400);
  }
  // image は省略できる(文字だけの読み取り)。付けるときは mimeType も必要。
  if (!body.prompt || (body.image && !body.mimeType)) return json({ error: 'prompt が必要です(image を付けるときは mimeType も)' }, 400);
  if (body.image && body.image.length > MAX_IMAGE_BASE64_CHARS) return json({ error: '画像が大きすぎます' }, 413);
  if (body.prompt.length > MAX_PROMPT_CHARS) return json({ error: '文章が長すぎます' }, 413);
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
  if (!res) return json({ error: 'Gemini が時間内に答えませんでした', detail: lastError }, 504);
  if (res.status === 503) return json({ error: 'AI（Gemini）が混み合っています。少し待って、もう一度試してください', detail: (await res.text()).slice(0, 500) }, 503);
  if (res.status === 429) return json({ error: 'AI（Gemini）の無料枠の上限に達しました。しばらく待ってから、もう一度試してください', detail: (await res.text()).slice(0, 500) }, 429);
  if (!res.ok) return json({ error: `Gemini がエラーを返しました (${res.status})`, detail: (await res.text()).slice(0, 500) }, 502);
  const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  return json({ text });
}

// /api/* だけを受け持つ(開発サーバーからも使う)
export async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/api/check' && request.method === 'POST') {
    const auth = checkPasscode(request, env);
    return auth.ok ? json({ ok: true, keySet: Boolean(env.GEMINI_API_KEY) }) : json({ error: auth.error }, auth.status);
  }
  if (url.pathname === '/api/gemini' && request.method === 'POST') return callGemini(request, env);
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('not found', { status: 404 });
  },
};
