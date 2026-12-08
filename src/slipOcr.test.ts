import { describe, expect, it } from 'vitest';
import {
  CONTROL_COLUMNS, checkHours, checkSlip, controlRows, dayNightOf, matchName, normalizeDate, normalizeTime,
  emptyOcrSlip, ocrToSlipData, parseOcrText, slipDataToOcr, splitByIssuer, toCsv, toTsv, searchSlips, listRows, type ArchivedSlip, type OcrSlip,
} from './slipOcr';

const slip = (p: Partial<OcrSlip> = {}): OcrSlip => ({
  issuer: 'GLS', formTitle: '警備報告書', customer: '(株)テスト建設', date: '2026-11-09', startTime: '08:30', endTime: '17:30',
  breakHours: '1', actualHours: '8', overtimeHours: '', work: '架空の道路工事', place: '', duty: '規制員',
  workers: [{ name: '山田 太郎', task: '' }, { name: '鈴木 花子', task: '保安員' }], remarks: '', slipNo: '', ...p,
});

describe('parseOcrText', () => {
  it('複数伝票を配列で読み、値をそろえる', () => {
    const text = JSON.stringify({
      slips: [
        { issuer: 'GLS', customer: ' (株)A ', date: '2026年11月9日', startTime: '４：３０', endTime: '19:00', breakHours: '1.0H', actualHours: '13.5',
          workers: [{ name: '山田 太郎', task: '' }, { name: '' }] },
        { issuer: 'SMC', customer: 'B', startTime: '8:30', endTime: '17:30', workers: [] },
      ],
    });
    const r = parseOcrText(text);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ customer: '(株)A', date: '2026-11-09', startTime: '04:30', breakHours: '1.0', workers: [{ name: '山田 太郎', task: '' }] });
    expect(r[1].issuer).toBe('SMC');
  });
  it('配列だけ・コードブロックつきでも読める。未知の発行元は other', () => {
    expect(parseOcrText('```json\n[{"issuer":"x","customer":"A","workers":[]}]\n```')[0].issuer).toBe('other');
  });
  it('伝票でない写真は空配列、壊れた応答は例外', () => {
    expect(parseOcrText('{"slips":[]}')).toEqual([]);
    expect(() => parseOcrText('{"a":1}')).toThrow();
    expect(() => parseOcrText('not json')).toThrow();
  });
});

describe('normalizeTime', () => {
  it('いろいろな書き方を HH:mm にする', () => {
    expect(normalizeTime('4:30')).toBe('04:30');
    expect(normalizeTime('４：３０')).toBe('04:30');
    expect(normalizeTime('1700')).toBe('17:00');
    expect(normalizeTime('8時')).toBe('08:00');
    expect(normalizeTime('翌2:30')).toBe('02:30');
    expect(normalizeTime('abc')).toBe('');
    expect(normalizeTime('25:00')).toBe('');
  });
});

describe('normalizeDate', () => {
  it('西暦・令和・Rの書き方を YYYY-MM-DD にする', () => {
    expect(normalizeDate('2026年11月9日')).toBe('2026-11-09');
    expect(normalizeDate('令和8年11月9日')).toBe('2026-11-09');
    expect(normalizeDate('R8 11/9')).toBe('2026-11-09');
    expect(normalizeDate('11/9')).toBe('');
  });
});

describe('dayNightOf', () => {
  it('開始時刻で昼夜を決める', () => {
    expect(dayNightOf('05:00')).toBe('昼');
    expect(dayNightOf('11:00')).toBe('昼');
    expect(dayNightOf('16:00')).toBe('夜');
    expect(dayNightOf('22:00')).toBe('夜');
    expect(dayNightOf('04:30')).toBe('要確認');
    expect(dayNightOf('13:00')).toBe('要確認');
    expect(dayNightOf('')).toBe('要確認');
  });
});

describe('checkHours', () => {
  it('開始−終了−休憩=実働なら問題なし', () => {
    expect(checkHours(slip())).toBeNull();
    expect(checkHours(slip({ startTime: '04:30', endTime: '19:00', breakHours: '1', actualHours: '13.5' }))).toBeNull();
  });
  it('日またぎを翌日として数える', () => {
    expect(checkHours(slip({ startTime: '20:00', endTime: '05:00', breakHours: '1', actualHours: '8' }))).toBeNull();
  });
  it('食い違い・未記入・時刻なしを知らせる', () => {
    expect(checkHours(slip({ actualHours: '9' }))).toContain('合いません');
    expect(checkHours(slip({ actualHours: '' }))).toContain('未記入');
    expect(checkHours(slip({ startTime: '' }))).toContain('読めていません');
  });
});

describe('matchName', () => {
  const roster = ['山田 太郎', '鈴木 花子', '佐藤 次郎', '佐籐 次朗'];
  it('空白の違いは同じ人', () => expect(matchName('山田太郎', roster)).toEqual({ status: 'exact', match: '山田 太郎' }));
  it('1文字違いで候補が1人なら、たぶんこの人', () => expect(matchName('鈴木 華子', roster)).toEqual({ status: 'fuzzy', match: '鈴木 花子' }));
  it('候補が複数なら決めつけない', () => expect(matchName('佐藤 次朗', roster).status).toBe('none'));
  it('名簿にない人', () => expect(matchName('田中 三郎', roster).status).toBe('none'));
});

describe('checkSlip', () => {
  const roster = ['山田 太郎', '鈴木 花子'];
  it('問題のない伝票は警告なし', () => expect(checkSlip(slip(), roster, ['(株)テスト建設'])).toEqual([]));
  it('名簿にない人・元請け・日付・時間・発行元を警告する', () => {
    const w = checkSlip(slip({ issuer: 'other', customer: '未登録商事', date: '', startTime: '04:30', endTime: '19:00', workers: [{ name: '田中 三郎', task: '' }] }), roster, ['(株)テスト建設']);
    const fields = w.map((x) => x.field);
    expect(fields).toEqual(expect.arrayContaining(['issuer', 'customer', 'date', 'time', 'hours', 'worker']));
  });
});

describe('出力', () => {
  const gls = slip();
  const smc = slip({ issuer: 'SMC', customer: '架空NCS' });
  const other = slip({ issuer: 'other' });
  it('発行元で振り分け、GLS・SMC 以外は管制表に出さない', () => {
    const r = splitByIssuer([gls, smc, other]);
    expect(r.GLS).toEqual([gls]);
    expect(r.SMC).toEqual([smc]);
    expect(r.others).toEqual([other]);
  });
  it('作業員ごとに1行、B〜K の10列', () => {
    const rows = controlRows([gls]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveLength(CONTROL_COLUMNS.length);
    expect(rows[0]).toEqual(['(株)テスト建設', '', '架空の道路工事', '規制員', '山田 太郎', '', '', '昼', '08:30', '17:30']);
    expect(rows[1][3]).toBe('保安員');
  });
  it('TSV と CSV(BOM・見出しつき・引用符のエスケープ)', () => {
    expect(toTsv([['a\tb', 'c\nd']])).toBe('a b\tc d');
    const csv = toCsv([['a,b', 'x"y', '', '', '', '', '', '', '', '']]);
    expect(csv.startsWith('﻿契約先,元請名')).toBe(true);
    expect(csv).toContain('"a,b","x""y"');
  });
  it('台帳用の SlipData に変換(作業員の区分が空なら業務内容を使う)', () => {
    const d = ocrToSlipData(gls);
    expect(d.workers).toEqual([{ name: '山田 太郎', task: '規制員' }, { name: '鈴木 花子', task: '保安員' }]);
    expect(d.memo).toBe('');
  });
});

describe('伝票一覧との変換', () => {
  it('SlipData ⇄ OcrSlip で発行元と内容が保たれ、発行元なしは other になる', () => {
    const o = { ...emptyOcrSlip('SMC'), date: '2026-11-01', customer: '(株)テスト建設', startTime: '08:00', workers: [{ name: '山田 太郎', task: '規制' }] };
    const data = ocrToSlipData(o);
    expect(data.issuer).toBe('SMC');
    const back = slipDataToOcr(data, '2026-11-01');
    expect(back).toMatchObject({ issuer: 'SMC', date: '2026-11-01', customer: '(株)テスト建設', startTime: '08:00' });
    expect(back.workers).toEqual([{ name: '山田 太郎', task: '規制' }]);
    const { issuer: _i, ...noIssuer } = data;
    expect(slipDataToOcr(noIssuer, '2026-11-01').issuer).toBe('other');
  });
  it('手入力用の空の伝票は作業員の空行を1つ持つ', () => {
    expect(emptyOcrSlip('GLS').workers).toEqual([{ name: '', task: '' }]);
  });
});

describe('記録の検索', () => {
  const arc = (p: Partial<ArchivedSlip>): ArchivedSlip => ({ ...slip(), aid: 'a', fileName: 'x.jpg', savedAt: 0, ...p });
  const list = [
    arc({ aid: '1', date: '2026-11-09', customer: '(株)テスト建設' }),
    arc({ aid: '2', date: '2026-12-02', customer: 'ＡＢＣ道路', workers: [{ name: '佐藤　一郎', task: '' }] }),
    arc({ aid: '3', date: '', customer: 'ＡＢＣ道路', workers: [] }),
  ];
  const q = { from: '', to: '', customer: '', worker: '' };

  it('条件なしなら全部(隊員がいなければ1行)', () => {
    expect(searchSlips(list, q)).toHaveLength(2 + 1 + 1);
  });
  it('年月日で絞る(日付がない伝票は、日付で絞るとき除く)', () => {
    expect(searchSlips(list, { ...q, from: '2026-12-01', to: '2026-12-31' }).map((r) => r.slip.aid)).toEqual(['2']);
    expect(searchSlips(list, { ...q, to: '2026-11-30' }).map((r) => r.slip.aid)).toEqual(['1', '1']);
  });
  it('元請は全角半角・大文字小文字を無視して部分一致', () => {
    expect(searchSlips(list, { ...q, customer: 'abc' }).map((r) => r.slip.aid)).toEqual(['2', '3']);
  });
  it('隊員は空白の違いを無視し、その人の行だけを返す', () => {
    const r = searchSlips(list, { ...q, worker: '山田太郎' });
    expect(r.map((x) => x.worker)).toEqual(['山田 太郎']);
    expect(searchSlips(list, { ...q, worker: '佐藤 一郎' })).toHaveLength(1);
    expect(searchSlips(list, { ...q, worker: '存在しない' })).toHaveLength(0);
  });
  it('一覧の行は、作業員ごとに1行(名前なしは1行)', () => {
    expect(listRows([slip()])).toHaveLength(2);
    expect(listRows([slip({ workers: [] })])).toHaveLength(1);
  });
});
