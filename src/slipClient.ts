import { SLIP_OCR_PROMPT, SLIP_OCR_SCHEMA, SLIP_TEXT_PROMPT, parseOcrText, type OcrSlip } from './slipOcr';

// 写真を縮小して、サーバーの窓口 /api/gemini に送り、読み取り結果を受け取る。合言葉(x-passcode)を付けて呼ぶ。

const PASS_KEY = 'slip-reader-passcode';
export const getPasscode = () => sessionStorage.getItem(PASS_KEY) ?? '';
export const setPasscode = (v: string) => (v ? sessionStorage.setItem(PASS_KEY, v) : sessionStorage.removeItem(PASS_KEY));

export class OcrError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

const toBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new Error('写真を読み込めませんでした'));
    r.readAsDataURL(blob);
  });

export async function compressImage(file: File, maxSize = 1600, quality = 0.85): Promise<File> {
  if (!file.type.startsWith('image/')) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

// 合言葉の確認。通れば true、違えば false。サーバーに届かなければ例外。
// 通ったときの who は「人1」などの表示名(更新履歴に出る名前)。
export async function checkPasscode(pass: string): Promise<{ keySet: boolean; who?: string } | null> {
  const res = await fetch('/api/check', { method: 'POST', headers: { 'x-passcode': pass } });
  if (res.status === 401) return null;
  if (!res.ok) throw new OcrError(`サーバーの状態を確認できません(${res.status})`, res.status);
  return (await res.json()) as { keySet: boolean; who?: string };
}

export interface LogRow {
  at: number;
  who: string;
  action: string;
  detail: string;
}
export interface LogResult {
  rows: LogRow[];
  more: boolean;
  people: string[];
  keepDays: number;
}

// 更新履歴(全員分)を、表示名・期間(日本時間の日付)で絞って受け取る。新しい順。
export async function fetchLogs(filter: { who?: string; from?: string; to?: string }): Promise<LogResult> {
  const q = new URLSearchParams(Object.entries(filter).filter(([, v]) => v) as [string, string][]);
  let res: Response;
  try {
    res = await fetch(`/api/log?${q}`, { headers: { 'x-passcode': getPasscode() } });
  } catch {
    throw new OcrError('通信できませんでした');
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new OcrError(body?.error ?? `更新履歴を読めませんでした(${res.status})`, res.status);
  }
  return (await res.json()) as LogResult;
}

export async function readSlipPhoto(file: File): Promise<OcrSlip[]> {
  const small = await compressImage(file);
  return callOcr({ prompt: SLIP_OCR_PROMPT, image: await toBase64(small), mimeType: small.type || 'image/jpeg' });
}

// 文字だけの報告(LINE など)を読み取る。画像は送らない。
export async function readSlipText(text: string): Promise<OcrSlip[]> {
  return callOcr({ prompt: SLIP_TEXT_PROMPT + text.trim() });
}

async function callOcr(payload: { prompt: string; image?: string; mimeType?: string }): Promise<OcrSlip[]> {
  let res: Response;
  try {
    res = await fetch('/api/gemini', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-passcode': getPasscode() },
      body: JSON.stringify({ ...payload, schema: SLIP_OCR_SCHEMA }),
    });
  } catch {
    throw new OcrError('通信できませんでした');
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; detail?: string } | null;
    if (res.status === 404 || res.status === 405) throw new OcrError('この環境ではAI読み取りは使えません(サーバーが動いていません)', res.status);
    const detail = body?.detail ? ` ${body.detail.slice(0, 200)}` : '';
    throw new OcrError(`${body?.error ?? `読み取りに失敗しました(${res.status})`}${detail}`, res.status);
  }
  const { text } = (await res.json()) as { text?: string };
  try {
    return parseOcrText(text ?? '');
  } catch {
    throw new OcrError('AIの答えを読み取れませんでした。もう一度試してください');
  }
}
