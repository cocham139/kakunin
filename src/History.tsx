import { useEffect, useMemo, useState } from 'react';
import { LIST_COLUMNS, listRow, searchSlips, toCsv, type ArchivedSlip, type HistoryRow } from './slipOcr';
import { archiveAll, archiveClear, archiveDelete } from './store';

// この端末に残した伝票の記録を、年月日・元請・隊員で探す。並べ替えと CSV 保存もできる。

type SortKey = 'date' | 'customer' | 'worker' | 'issuer';
const SORT_LABEL: Record<SortKey, string> = { date: '日付', customer: '元請', worker: '隊員', issuer: '発行元' };

const keyOf = (r: HistoryRow, k: SortKey) => (k === 'date' ? r.slip.date : k === 'customer' ? r.slip.customer : k === 'worker' ? r.worker : r.slip.issuer);

export default function History() {
  const [all, setAll] = useState<ArchivedSlip[] | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [customer, setCustomer] = useState('');
  const [worker, setWorker] = useState('');
  const [sort, setSort] = useState<SortKey>('date');
  const [desc, setDesc] = useState(true);
  const [usage, setUsage] = useState('');
  const [err, setErr] = useState('');

  const load = () => archiveAll<ArchivedSlip>().then(setAll, () => setErr('記録を読み込めませんでした。'));
  useEffect(() => {
    void load();
    navigator.storage?.estimate?.().then((e) => e.usage != null && setUsage(`${(e.usage / 1024 / 1024).toFixed(1)}MB`)).catch(() => undefined);
    void navigator.storage?.persist?.().catch(() => undefined); // ブラウザが自動で消さないよう頼む
  }, []);

  const rows = useMemo(() => {
    const found = searchSlips(all ?? [], { from, to, customer, worker });
    return found.sort((a, b) => {
      const c = keyOf(a, sort).localeCompare(keyOf(b, sort), 'ja') || a.slip.date.localeCompare(b.slip.date) || a.slip.startTime.localeCompare(b.slip.startTime);
      return desc ? -c : c;
    });
  }, [all, from, to, customer, worker, sort, desc]);

  const head = (k: SortKey) => (
    <th>
      <button type="button" className="th-btn" onClick={() => (sort === k ? setDesc(!desc) : (setSort(k), setDesc(k === 'date')))}>
        {SORT_LABEL[k]}{sort === k ? (desc ? ' ▼' : ' ▲') : ''}
      </button>
    </th>
  );

  const download = () => {
    const url = URL.createObjectURL(new Blob([toCsv(rows.map((r) => listRow(r.slip, r.worker, r.task)), LIST_COLUMNS)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = '伝票_検索結果.csv';
    a.click();
    URL.revokeObjectURL(url);
  };
  const remove = async (s: ArchivedSlip) => {
    if (!window.confirm(`${s.date || '日付なし'} ${s.customer} の伝票1枚を、記録から消します。よろしいですか?`)) return;
    await archiveDelete([s.aid]);
    void load();
  };
  const clearHistory = async () => {
    if (!window.confirm('記録を、すべて消します(元に戻せません)。よろしいですか?')) return;
    await archiveClear();
    void load();
  };
  const reset = () => { setFrom(''); setTo(''); setCustomer(''); setWorker(''); };
  const setMonth = (v: string) => {
    if (!v) return reset();
    const [y, m] = v.split('-').map(Number);
    const last = new Date(y, m, 0).getDate();
    setFrom(`${v}-01`);
    setTo(`${v}-${String(last).padStart(2, '0')}`);
  };

  if (!all) return <div className="empty">{err || '記録を読み込み中…'}</div>;
  return (
    <div className="history">
      <h2>📚 記録を検索</h2>
      <p className="hint">読み取った伝票は、この端末のブラウザに自動で残っています(いま {all.length} 枚{usage && `・端末の使用量 ${usage}`})。条件を入れると、その場で絞り込めます。</p>
      <div className="row search">
        <label className="field small"><span>月でまとめて</span><input type="month" value={from.slice(0, 7) === to.slice(0, 7) && from.endsWith('-01') ? from.slice(0, 7) : ''} onChange={(e) => setMonth(e.target.value)} /></label>
        <label className="field small"><span>日付(から)</span><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="field small"><span>日付(まで)</span><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label className="field"><span>元請(お客様名の一部)</span><input value={customer} onChange={(e) => setCustomer(e.target.value)} /></label>
        <label className="field"><span>隊員(名前の一部)</span><input value={worker} onChange={(e) => setWorker(e.target.value)} /></label>
        <button className="btn-secondary" onClick={reset}>条件をクリア</button>
      </div>
      <div className="out">
        <strong>{rows.length}件</strong>
        <button className="btn-primary" disabled={rows.length === 0} onClick={download}>この結果をCSVで保存</button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {head('date')}{head('issuer')}{head('customer')}
              <th>工事名</th>{head('worker')}<th>業務</th><th>時間</th><th>実働h</th><th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.slip.aid}-${i}`}>
                <td>{r.slip.date || '—'}</td>
                <td>{r.slip.issuer === 'other' ? '他' : r.slip.issuer}</td>
                <td>{r.slip.customer}</td>
                <td>{r.slip.work}</td>
                <td>{r.worker}</td>
                <td>{r.task}</td>
                <td>{r.slip.startTime}{r.slip.endTime && `〜${r.slip.endTime}`}</td>
                <td>{r.slip.actualHours}</td>
                <td><button type="button" className="btn-icon" title="この伝票を記録から消す" onClick={() => void remove(r.slip)}>×</button></td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={9} className="empty">{all.length === 0 ? 'まだ記録がありません。写真を読み取ると、ここに残ります。' : '条件に合う伝票がありません。'}</td></tr>}
          </tbody>
        </table>
      </div>
      {all.length > 0 && <p><button className="btn-secondary" onClick={() => void clearHistory()}>🗑 記録をすべて消す</button></p>}
    </div>
  );
}
