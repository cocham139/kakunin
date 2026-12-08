import { useState } from 'react';
import { CONTROL_COLUMNS, controlRows, splitByIssuer, toCsv, toTsv, type OcrSlip } from './slipOcr';

// 伝票を、管制表(GLS版・SMC版)の B〜K 列に貼り付けられる形(コピー / CSV)で出す。
export default function Outputs({ slips, unsetLabel = '発行元がGLS・SMCでない' }: { slips: OcrSlip[]; unsetLabel?: string }) {
  const [notice, setNotice] = useState('');
  const { GLS, SMC, others } = splitByIssuer(slips);
  const dates = new Set(slips.filter((s) => s.issuer !== 'other').map((s) => s.date));

  const copy = async (label: string, list: OcrSlip[]) => {
    try {
      await navigator.clipboard.writeText(toTsv(controlRows(list)));
      setNotice(`${label}の ${controlRows(list).length} 行をコピーしました。管制表の B列(契約先)の先頭セルを選んで貼り付けてください。`);
    } catch {
      setNotice('コピーできませんでした。CSVを保存してお使いください。');
    }
  };
  const download = (label: string, list: OcrSlip[]) => {
    const url = URL.createObjectURL(new Blob([toCsv(controlRows(list))], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `管制表用_${label}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const group = (label: string, list: OcrSlip[]) => (
    <div className="ocr-out">
      <strong>{label}</strong>
      <span>伝票 {list.length}枚 / {controlRows(list).length}行</span>
      <button className="btn-primary" disabled={list.length === 0} onClick={() => copy(label, list)}>貼り付け用にコピー</button>
      <button className="btn-secondary" disabled={list.length === 0} onClick={() => download(label, list)}>CSVを保存</button>
    </div>
  );

  return (
    <div className="ocr-outputs">
      <h4>管制表用の出力(B〜K列: {CONTROL_COLUMNS.join(' / ')})</h4>
      {dates.size > 1 && <div className="empty-hint">⚠ 日付が複数あります。管制表は日別シートなので、日ごとに分けて貼り付けてください。</div>}
      {group('GLS', GLS)}
      {group('SMC', SMC)}
      {others.length > 0 && <p className="org-hint">{unsetLabel}伝票 {others.length}枚は、管制表には入れません(発行元を直すと入ります)。</p>}
      {notice && <div className="empty-hint">{notice}</div>}
    </div>
  );
}
