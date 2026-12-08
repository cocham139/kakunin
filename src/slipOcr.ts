import type { SlipData } from './types';

// 伝票の写真を AI(Gemini)に読ませた結果を、確認・補正して、管制表の B〜K 列に貼り付けられる形にするための処理。
// 画面にも通信にも依存しない部分だけをここに置く(テストしやすくするため)。

// 伝票の発行元(紙の下に印刷されている会社)。GLS=警備報告書(GOOD LUCK Security)、SMC=作業証明書(サンミック)。
export type SlipIssuer = 'GLS' | 'SMC' | 'other';

export interface OcrSlip {
  issuer: SlipIssuer;
  formTitle: string; // 伝票の題名(警備報告書・作業証明書など)
  customer: string; // お客様名・元請名
  date: string; // YYYY-MM-DD(読めなければ空)
  startTime: string; // HH:mm
  endTime: string;
  breakHours: string;
  actualHours: string;
  overtimeHours: string;
  work: string; // 件名・工事名・現場名
  place: string;
  duty: string; // 業務内容(規制員・保安員など。丸がついたもの)
  workers: { name: string; task: string }[];
  remarks: string;
  slipNo: string;
}

const STR = { type: 'string' } as const;

// Gemini の responseSchema。1枚の写真に複数の伝票が写っていることがあるので、配列で返させる。
export const SLIP_OCR_SCHEMA = {
  type: 'object',
  properties: {
    slips: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          issuer: { type: 'string', enum: ['GLS', 'SMC', 'other'] },
          formTitle: STR,
          customer: STR,
          date: STR,
          startTime: STR,
          endTime: STR,
          breakHours: STR,
          actualHours: STR,
          overtimeHours: STR,
          work: STR,
          place: STR,
          duty: STR,
          workers: { type: 'array', items: { type: 'object', properties: { name: STR, task: STR }, required: ['name'] } },
          remarks: STR,
          slipNo: STR,
        },
        required: ['issuer', 'customer', 'startTime', 'endTime', 'workers'],
      },
    },
  },
  required: ['slips'],
} as const;

export const SLIP_OCR_PROMPT = `写真に写っている警備・作業の伝票(警備報告書・作業証明書・業務報告書など)を読み取り、JSONで返してください。
- 1枚の写真に伝票が複数写っていることがあります。伝票1枚ごとに slips の要素を1つ作ってください。重なって隠れている伝票や、他の伝票の控え(複写)は、読める1枚分だけにしてください。
- 伝票ではない写真(メモ・レシート・風景など)は slips を空の配列にしてください。
- issuer は紙に印刷された発行会社で判定します。「GLS」「GOOD LUCK Security」のロゴ=GLS、「サンミック」「SMC」=SMC、それ以外や判別できないもの=other。
- customer は「お客様名」または「元請名」の手書き。(株)(有)などはそのまま。
- date は YYYY-MM-DD。令和の年は西暦に直す。読めなければ空文字。
- startTime/endTime は 24 時間の HH:mm(例 4:30 → 04:30)。breakHours/actualHours/overtimeHours は数字だけ(例 1.0、13.5)。
- work は「警備対象名(件名)」「工事名」「現場名」。place は警備対象所在地。duty は業務内容で丸がついているもの(例 規制員)。
- workers は氏名欄の記入のある行だけ。氏名は手書きのとおりに(推測で補わない)。task は行に書かれた区分があれば。
- remarks は備考。slipNo は伝票番号(No.)があれば。
- 読めない項目は空文字にしてください。推測で埋めないでください。`;

// LINE などで届いた文字の報告を読ませるとき用(本文はあとに付ける)。
export const SLIP_TEXT_PROMPT = `LINE などで届いた、文字の報告です。内容を伝票として読み取り、JSONで返してください。\n${SLIP_OCR_PROMPT.replaceAll('写真', '文章').split('\n').slice(1).join('\n')}\n- issuer は文章に会社名の手がかりがなければ other にしてください。\n\n【報告の文章】\n`;

// 手入力用の空の伝票。
export function emptyOcrSlip(issuer: SlipIssuer = 'GLS'): OcrSlip {
  return {
    issuer, formTitle: '', customer: '', date: '', startTime: '', endTime: '', breakHours: '', actualHours: '', overtimeHours: '',
    work: '', place: '', duty: '', workers: [{ name: '', task: '' }], remarks: '', slipNo: '',
  };
}

const FULL_TO_HALF =(s: string) =>
  s.replace(/[０-９：．]/g, (c) => (c === '：' ? ':' : c === '．' ? '.' : String.fromCharCode(c.charCodeAt(0) - 0xfee0)));

const asStr = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

// "4:30" "４：３０" "430" "4時30分" → "04:30"。読めなければ空文字。
export function normalizeTime(raw: string): string {
  const s = FULL_TO_HALF(raw).replace(/[\s翌]/g, ''); // 「翌2:30」の「翌」は取る
  const m = s.match(/^(\d{1,2})(?::|時)(\d{1,2})?分?$/) ?? s.match(/^(\d{1,2})(\d{2})$/);
  if (!m) return '';
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 24 || min > 59) return '';
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

const normalizeNumber = (raw: string) => {
  const m = FULL_TO_HALF(raw).match(/\d+(\.\d+)?/);
  return m ? m[0] : '';
};

export function normalizeDate(raw: string): string {
  const era = FULL_TO_HALF(raw).match(/(?:令和|R)\s*(\d{1,2})\D+(\d{1,2})\D+(\d{1,2})/i);
  if (era) return `${2018 + Number(era[1])}-${era[2].padStart(2, '0')}-${era[3].padStart(2, '0')}`;
  const m = FULL_TO_HALF(raw).match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}

function normalizeSlip(v: unknown): OcrSlip | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const issuer: SlipIssuer = o.issuer === 'GLS' || o.issuer === 'SMC' ? o.issuer : 'other';
  const workers = Array.isArray(o.workers)
    ? o.workers.flatMap((w) => {
        const r = (w ?? {}) as Record<string, unknown>;
        const name = asStr(r.name);
        return name ? [{ name, task: asStr(r.task) }] : [];
      })
    : [];
  return {
    issuer,
    formTitle: asStr(o.formTitle),
    customer: asStr(o.customer),
    date: normalizeDate(asStr(o.date)),
    startTime: normalizeTime(asStr(o.startTime)),
    endTime: normalizeTime(asStr(o.endTime)),
    breakHours: normalizeNumber(asStr(o.breakHours)),
    actualHours: normalizeNumber(asStr(o.actualHours)),
    overtimeHours: normalizeNumber(asStr(o.overtimeHours)),
    work: asStr(o.work),
    place: asStr(o.place),
    duty: asStr(o.duty),
    workers,
    remarks: asStr(o.remarks),
    slipNo: asStr(o.slipNo),
  };
}

// Gemini が返した文字列(JSON)を、伝票の配列にする。壊れていれば例外(画面側で「読めませんでした」と出す)。
export function parseOcrText(text: string): OcrSlip[] {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  const data: unknown = JSON.parse(cleaned);
  const list = Array.isArray(data) ? data : (data as { slips?: unknown })?.slips;
  if (!Array.isArray(list)) throw new Error('伝票の一覧が見つかりません');
  return list.flatMap((x) => {
    const s = normalizeSlip(x);
    return s ? [s] : [];
  });
}

export function ocrToSlipData(o: OcrSlip): SlipData {
  return {
    customer: o.customer,
    place: o.place,
    work: o.work,
    startTime: o.startTime,
    endTime: o.endTime,
    breakHours: o.breakHours,
    actualHours: o.actualHours,
    overtimeHours: o.overtimeHours,
    workers: o.workers.map((w) => ({ name: w.name, task: w.task || o.duty })),
    slipNo: o.slipNo,
    memo: o.remarks,
    issuer: o.issuer,
    ...(o.formTitle ? { formTitle: o.formTitle } : {}),
  };
}

// 伝票一覧に登録した伝票(日付は資料側が持つ)を、管制表の出力用の形に戻す。発行元が未設定のものは other 扱い。
export function slipDataToOcr(s: SlipData, date: string): OcrSlip {
  return {
    issuer: s.issuer ?? 'other',
    formTitle: s.formTitle ?? '',
    customer: s.customer,
    date,
    startTime: s.startTime,
    endTime: s.endTime,
    breakHours: s.breakHours,
    actualHours: s.actualHours,
    overtimeHours: s.overtimeHours,
    work: s.work,
    place: s.place,
    duty: '',
    workers: s.workers.map((w) => ({ name: w.name, task: w.task })),
    remarks: s.memo,
    slipNo: s.slipNo,
  };
}

// ---- 自動チェック ----

export type DayNight = '昼' | '夜' | '要確認';

// 開始時刻で昼夜をなんとなく判定する(5〜11時=昼、16〜22時=夜、ほかは要確認)。
export function dayNightOf(startTime: string): DayNight {
  const t = normalizeTime(startTime);
  if (!t) return '要確認';
  const min = Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  if (min >= 5 * 60 && min <= 11 * 60) return '昼';
  if (min >= 16 * 60 && min <= 22 * 60) return '夜';
  return '要確認';
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

// 「終了 − 開始 − 休憩」が実働と合っているか。合っていれば null、食い違いなら説明の文。日またぎ(終了が開始以前)は翌日として数える。
export function checkHours(s: Pick<OcrSlip, 'startTime' | 'endTime' | 'breakHours' | 'actualHours'>): string | null {
  if (!s.startTime || !s.endTime) return '開始・終了の時刻が読めていません';
  if (!s.actualHours) return '実働が未記入です';
  const start = toMin(s.startTime);
  let end = toMin(s.endTime);
  if (end <= start) end += 24 * 60;
  const expected = (end - start) / 60 - (Number(s.breakHours) || 0);
  const actual = Number(s.actualHours);
  if (Math.abs(expected - actual) > 0.26) return `実働が合いません(時刻と休憩からは ${expected}h、伝票は ${actual}h)`;
  return null;
}

const squash = (s: string) => s.replace(/[\s　・,.、。]+/g, '');

function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

export type NameMatch = { status: 'exact'; match: string } | { status: 'fuzzy'; match: string } | { status: 'none' };

// 名簿との照合。空白の違いは同じ扱い。1文字違いで候補が1人だけなら「たぶんこの人」として返す。
export function matchName(name: string, roster: string[]): NameMatch {
  const key = squash(name);
  if (!key) return { status: 'none' };
  const exact = roster.find((r) => squash(r) === key);
  if (exact) return { status: 'exact', match: exact };
  if (key.length >= 3) {
    const near = roster.filter((r) => distance(squash(r), key) <= 1);
    if (near.length === 1) return { status: 'fuzzy', match: near[0] };
  }
  return { status: 'none' };
}

export interface SlipWarning {
  field: 'hours' | 'time' | 'worker' | 'customer' | 'date' | 'issuer';
  message: string;
}

export function checkSlip(s: OcrSlip, roster: string[], customers: string[]): SlipWarning[] {
  const out: SlipWarning[] = [];
  const hours = checkHours(s);
  if (hours) out.push({ field: 'hours', message: hours });
  if (s.startTime && dayNightOf(s.startTime) === '要確認') out.push({ field: 'time', message: '開始時刻から昼夜を判定できません(要確認)' });
  if (!s.date) out.push({ field: 'date', message: '日付が読めていません' });
  if (s.issuer === 'other') out.push({ field: 'issuer', message: 'GLS・SMC の伝票ではないようです(管制表には入れません)' });
  if (!s.customer) out.push({ field: 'customer', message: 'お客様名が読めていません' });
  else if (customers.length > 0 && matchName(s.customer, customers).status === 'none')
    out.push({ field: 'customer', message: `「${s.customer}」は登録済みの元請けにありません` });
  if (s.workers.length === 0) out.push({ field: 'worker', message: '作業員が読めていません' });
  for (const w of s.workers) {
    const m = matchName(w.name, roster);
    if (m.status === 'none') out.push({ field: 'worker', message: `「${w.name}」は名簿にありません` });
    else if (m.status === 'fuzzy') out.push({ field: 'worker', message: `「${w.name}」は名簿の「${m.match}」では?` });
  }
  return out;
}

// ---- 管制表向けの出力 ----

// 管制表の入力列 B〜K の見出し(この順に貼り付ける)。
export const CONTROL_COLUMNS = ['契約先', '元請名', '工事名', '作業内容', '名前', '備考①', '備考②', '昼-夜', '開始', '終了'] as const;

export function controlRows(slips: OcrSlip[]): string[][] {
  return slips.flatMap((s) =>
    s.workers.map((w) => [s.customer, '', s.work, w.task || s.duty, w.name, s.remarks, '', dayNightOf(s.startTime), s.startTime, s.endTime]),
  );
}

// 発行元ごとに分ける。GLS・SMC 以外(NCセキュア等)は others に入れて、管制表には出さない。
export function splitByIssuer(slips: OcrSlip[]): { GLS: OcrSlip[]; SMC: OcrSlip[]; others: OcrSlip[] } {
  return {
    GLS: slips.filter((s) => s.issuer === 'GLS'),
    SMC: slips.filter((s) => s.issuer === 'SMC'),
    others: slips.filter((s) => s.issuer === 'other'),
  };
}

// Excel に貼り付けるためのタブ区切り(見出しなし)。セル内の改行・タブは空白にする。
export function toTsv(rows: string[][]): string {
  return rows.map((r) => r.map((c) => c.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
}

const csvCell = (c: string) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c);

// ダウンロード用の CSV(Excel で文字化けしないよう先頭に BOM。見出しつき)。
export function toCsv(rows: string[][], header: readonly string[] = CONTROL_COLUMNS): string {
  return '﻿' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// ---- 記録の検索(この端末に残した伝票を、年月日・元請・隊員で探す) ----

// 端末に残す伝票1枚。aid は、更新しても変わらない固有の印。
export interface ArchivedSlip extends OcrSlip {
  aid: string;
  fileName: string;
  savedAt: number;
}

export interface SlipQuery {
  from: string; // YYYY-MM-DD(空なら下限なし)
  to: string; // YYYY-MM-DD(空なら上限なし)
  customer: string; // 元請(お客様)名の一部
  worker: string; // 隊員名の一部
}

// 検索用にそろえる(全角半角・大文字小文字・空白の違いを無視する)
export const normalizeForSearch = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

export interface HistoryRow {
  slip: ArchivedSlip;
  worker: string;
  task: string;
}

// 1行=1人。隊員で探しているときは、その隊員の行だけを返す。
export function searchSlips(list: ArchivedSlip[], q: SlipQuery): HistoryRow[] {
  const c = normalizeForSearch(q.customer);
  const w = normalizeForSearch(q.worker);
  const rows: HistoryRow[] = [];
  for (const slip of list) {
    if ((q.from || q.to) && !slip.date) continue;
    if (q.from && slip.date < q.from) continue;
    if (q.to && slip.date > q.to) continue;
    if (c && !normalizeForSearch(slip.customer).includes(c)) continue;
    const names = slip.workers.filter((x) => x.name.trim());
    const hit = w ? names.filter((x) => normalizeForSearch(x.name).includes(w)) : names;
    if (w && hit.length === 0) continue;
    if (hit.length === 0) rows.push({ slip, worker: '', task: slip.duty });
    else hit.forEach((x) => rows.push({ slip, worker: x.name, task: x.task || slip.duty }));
  }
  return rows;
}

// 一覧(控え用)の CSV。1行=1人。
export const LIST_COLUMNS = ['日付', '発行元', '元請(お客様)', '工事名', '場所', '業務内容', '開始', '終了', '休憩h', '実働h', '残業h', '伝票No.', '作業員', '備考'] as const;

export const listRow = (s: OcrSlip, worker: string, task: string): string[] => [
  s.date, s.issuer, s.customer, s.work, s.place, task, s.startTime, s.endTime, s.breakHours, s.actualHours, s.overtimeHours, s.slipNo, worker, s.remarks,
];

export function listRows(slips: OcrSlip[]): string[][] {
  return slips.flatMap((s) => {
    const names = s.workers.filter((w) => w.name.trim());
    return (names.length ? names : [{ name: '', task: '' }]).map((w) => listRow(s, w.name, w.task || s.duty));
  });
}
