import { useEffect, useState } from 'react';
import { fetchLogs, type LogResult } from './slipClient';

// 更新履歴: KAKUNIN に入れる人全員の、サーバーが見えた操作(ログイン・AI読み取り・失敗・混雑)を新しい順に見る。
// 人は合言葉の並び順の番号(人1・人2…)で出る。伝票の中身・写真・合言葉は記録していない。

const fmt = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export default function ActivityLog({ me, onUnauthorized }: { me: string; onUnauthorized: () => void }) {
  const [who, setWho] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState<LogResult | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  const load = () => {
    setLoading(true);
    setErr('');
    fetchLogs({ who, from, to })
      .then(setData, (e: { message?: string; status?: number }) => {
        if (e.status === 401) onUnauthorized();
        else setErr(e.message ?? '更新履歴を読めませんでした。');
      })
      .finally(() => setLoading(false));
  };
  useEffect(load, [who, from, to]); // eslint-disable-line react-hooks/exhaustive-deps

  const reset = () => { setWho(''); setFrom(''); setTo(''); };

  return (
    <div className="history">
      <h2>🕘 更新履歴</h2>
      <p className="hint">
        KAKUNIN に入れる人全員の操作が、新しい順に並びます(サーバーに届いた操作だけ: ログイン・AI読み取り・読み取りの失敗・混雑)。
        名前は合言葉の順番で「人1」「人2」…と出ます{me && `(あなたは${me})`}。
        伝票の中身や写真は記録していません。{data?.keepDays ?? 90}日たった記録は自動で消えます。
      </p>
      <div className="row search">
        <label className="field small">
          <span>表示名</span>
          <select value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">全員</option>
            {[...new Set([...(data?.people ?? []), ...(who ? [who] : [])])].map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label className="field small"><span>日付(から)</span><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="field small"><span>日付(まで)</span><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <button className="btn-secondary" onClick={reset}>条件をクリア</button>
        <button className="btn-secondary" disabled={loading} onClick={load}>🔄 最新にする</button>
      </div>
      {err && <div className="notice">⚠ {err}</div>}
      {data && (
        <>
          <div className="out">
            <strong>{data.rows.length}件</strong>
            {data.more && <span className="org-hint">(多いので新しい{data.rows.length}件だけ出しています。期間を絞ってください)</span>}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>日時</th><th>表示名</th><th>操作</th><th>補足</th></tr>
              </thead>
              <tbody>
                {data.rows.map((r, i) => (
                  <tr key={`${r.at}-${i}`}>
                    <td>{fmt.format(r.at)}</td>
                    <td>{r.who}</td>
                    <td>{r.action}</td>
                    <td>{r.detail}</td>
                  </tr>
                ))}
                {data.rows.length === 0 && <tr><td colSpan={4} className="empty">{who || from || to ? '条件に合う記録がありません。' : 'まだ記録がありません。'}</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
      {!data && !err && <div className="empty">更新履歴を読み込み中…</div>}
    </div>
  );
}
