import { useEffect, useRef, useState } from 'react';
import { OcrError, checkPasscode, getPasscode, readSlipPhoto, readSlipText, setPasscode } from './slipClient';
import { LIST_COLUMNS, checkSlip, dayNightOf, emptyOcrSlip, listRows, toCsv, type OcrSlip, type SlipIssuer } from './slipOcr';
import Outputs from './Outputs';
import { archiveDelete, archivePut, clearAll, deleteFile, loadAll, putFile, saveMeta } from './store';
import History from './History';
import ActivityLog from './ActivityLog';

// 伝票(写真・LINEの文字・手入力)を読み取り、確認・修正して、管制表用 / 一覧用の CSV・コピーで出す単体アプリ。
// 途中経過は、この端末のブラウザの中に自動で残す(サーバーには送らない)。更新・閉じても続きから再開できる。

type DraftSlip = OcrSlip & { uid: number; aid?: string };

interface Item {
  id: number;
  kind: 'photo' | 'text' | 'manual';
  fileName: string;
  url: string;
  file?: File;
  sourceText?: string;
  status: 'wait' | 'reading' | 'done' | 'error';
  error?: string;
  slips: DraftSlip[];
}

interface Job {
  id: number;
  run: () => Promise<OcrSlip[]>;
}

const GAP_MS = 3100; // 読み取りを始める間隔(無料枠の1分20回に収まる)
const CONCURRENCY = 3; // 同時に読み取る数(1枚ずつより速い。始める間隔は上のまま)
const MAX_FILES_PER_ADD = 50; // 1回に入れられる写真の上限
const newAid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ISSUER_LABEL: Record<SlipIssuer, string> = { GLS: 'GLS', SMC: 'SMC', other: 'それ以外(管制表に入れない)' };
const KIND_LABEL = { photo: '写真', text: 'テキスト', manual: '手入力' } as const;

function PasscodeGate({ onOk }: { onOk: (who: string) => void }) {
  const [pass, setPass] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await checkPasscode(pass);
      if (!r) setMsg('合言葉が違います。');
      else {
        setPasscode(pass);
        onOk(r.who ?? '');
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  };
  return (
    <div className="gate">
      <h1>KAKUNIN</h1>
      <p>合言葉を入れてください。</p>
      <input type="password" value={pass} autoFocus onChange={(e) => setPass(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && pass) void submit(); }} />
      <button className="btn-primary" disabled={!pass || busy} onClick={() => void submit()}>入る</button>
      {msg && <div className="notice">⚠ {msg}</div>}
    </div>
  );
}

export default function App() {
  const [authed, setAuthed] = useState(false);
  const [who, setWho] = useState(''); // 更新履歴に出る自分の表示名(人1 など)
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    const saved = getPasscode();
    if (!saved) { setChecking(false); return; }
    checkPasscode(saved).then((r) => { setAuthed(Boolean(r)); setWho(r?.who ?? ''); }, () => setAuthed(false)).finally(() => setChecking(false));
  }, []);
  if (checking) return <div className="gate">確認中...</div>;
  if (!authed) return <PasscodeGate onOk={(w) => { setWho(w); setAuthed(true); }} />;
  return <Reader who={who} onLogout={() => { setPasscode(''); setAuthed(false); setWho(''); }} />;
}

function Reader({ who, onLogout }: { who: string; onLogout: () => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [view, setView] = useState<'work' | 'history' | 'log'>('work');
  const [manualIssuer, setManualIssuer] = useState<SlipIssuer>('GLS');
  const zoomWin = useRef<Window | null>(null);
  const stop = useRef(false);
  const queue = useRef<Job[]>([]);
  const running = useRef(false);
  const nextId = useRef(1);
  const [loaded, setLoaded] = useState(false); // 前回の続きを読み込み終わったか(終わるまでは保存しない)
  const restored = useRef(false);

  const patch = (id: number, p: Partial<Item>) => setItems((cur) => cur.map((it) => (it.id === id ? { ...it, ...p } : it)));
  const patchSlip = (uid: number, p: Partial<DraftSlip>) =>
    setItems((cur) => cur.map((it) => ({ ...it, slips: it.slips.map((s) => (s.uid === uid ? { ...s, ...p } : s)) })));
  const removeSlip = (uid: number) => {
    const aid = items.flatMap((it) => it.slips).find((s) => s.uid === uid)?.aid;
    if (aid) void archiveDelete([aid]).catch(() => undefined);
    setItems((cur) => cur.map((it) => ({ ...it, slips: it.slips.filter((s) => s.uid !== uid) })));
  };
  const removeItem = (id: number) => {
    setItems((cur) => {
      cur.filter((it) => it.id === id && it.url).forEach((it) => URL.revokeObjectURL(it.url));
      return cur.filter((it) => it.id !== id);
    });
    void deleteFile(id).catch(() => undefined);
    void archiveDelete(items.filter((it) => it.id === id).flatMap((it) => it.slips.map((s) => s.aid ?? ''))).catch(() => undefined);
    queue.current = queue.current.filter((j) => j.id !== id);
  };
  const draft = (list: OcrSlip[]): DraftSlip[] => list.map((s) => ({ ...s, uid: nextId.current++, aid: newAid() }));

  // 読み取りの順番待ち。途中で追加されても、そのまま続けて読む。
  const drain = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    stop.current = false;
    let nextStart = 0; // 次の読み取りを始めてよい時刻(始める間隔を空けて、無料枠を超えないようにする)
    const worker = async () => {
      while (queue.current.length > 0 && !stop.current) {
        const job = queue.current.shift();
        if (!job) break;
        const startAt = Math.max(nextStart, Date.now());
        nextStart = startAt + GAP_MS;
        if (startAt > Date.now()) await sleep(startAt - Date.now());
        if (stop.current) {
          patch(job.id, { status: 'error', error: '中止しました' });
          break;
        }
        patch(job.id, { status: 'reading' });
        try {
          patch(job.id, { status: 'done', slips: draft(await job.run()) });
        } catch (e) {
          const err = e instanceof OcrError ? e : new OcrError(e instanceof Error ? e.message : String(e));
          patch(job.id, { status: 'error', error: err.message });
          if (err.status === 401) {
            stop.current = true;
            onLogout(); // 合言葉が変わった・切れた
          } else if (err.status === 403 || err.status === 404 || err.status === 405 || err.status === 500) {
            setNotice(err.message);
            stop.current = true; // 何度やっても通らない種類のエラー
          } else if (err.status === 503) {
            setNotice('AI（Gemini）が混み合っています。少し待ってから、残りを「🔄 もう一度読み取る」で入れてください。');
            stop.current = true; // 続けても同じ混雑に当たるので止める
          } else if (err.status === 429) {
            setNotice('短時間に読み取りすぎました。1分ほど待ってから、残りを「もう一度読み取る」で入れてください。');
            stop.current = true;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    queue.current.forEach((j) => patch(j.id, { status: 'error', error: '中止しました' }));
    queue.current = [];
    running.current = false;
    setBusy(false);
  };

  const runFor = (it: Item) =>
    it.kind === 'photo' && it.file ? () => readSlipPhoto(it.file!) : it.kind === 'text' && it.sourceText ? () => readSlipText(it.sourceText!) : null;

  // 読み取りに失敗した項目を、もう一度順番待ちに入れる(写真もテキストも入れ直さなくてよい)
  const retry = (it: Item) => {
    const run = runFor(it);
    if (!run) return;
    setNotice('');
    patch(it.id, { status: 'wait', error: undefined, slips: [] });
    queue.current.push({ id: it.id, run });
    void drain();
  };

  // 開いたとき、前回の続きを読み込む。読み取りの途中だったものは、自動でもう一度順番待ちに入れる。
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    loadAll<Omit<Item, 'url' | 'file'>>()
      .then(({ items: saved, files }) => {
        const list: Item[] = saved
          .map((it) => ({ ...it, slips: it.slips.map((s) => ({ ...s, aid: s.aid ?? newAid() })), file: files.get(it.id), url: files.get(it.id) ? URL.createObjectURL(files.get(it.id)!) : '' }))
          // 写真が見つからない読み取り前の項目は、読めないので外す
          .filter((it) => it.kind !== 'photo' || it.file || it.status === 'done');
        if (list.length > 0) {
          nextId.current = Math.max(...list.map((it) => Math.max(it.id, ...it.slips.map((s) => s.uid))), 0) + 1;
          setItems(list);
          setSelectedId(list[0].id);
          setNotice('前回の続きを開きました。');
          list.forEach((it) => {
            if (it.status === 'wait' || it.status === 'reading') {
              const run = runFor(it);
              if (run) {
                patch(it.id, { status: 'wait' });
                queue.current.push({ id: it.id, run });
              } else patch(it.id, { status: 'error', error: '前回の途中で止まりました' });
            }
          });
          if (queue.current.length > 0) void drain();
        }
      })
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 変更のたびに、少し待ってから保存する(文字入力のたびに書き込まないように)
  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => {
      saveMeta(items.map(({ url: _u, file: _f, ...rest }) => rest)).catch(() => setNotice('この端末への保存に失敗しました。更新すると途中経過が消えるかもしれません。'));
      // 読み取り・修正した伝票は、検索用の記録にも残す(中身のない空の伝票は除く)
      const now = Date.now();
      const records = items.flatMap((it) =>
        it.slips
          .filter((s) => s.aid && (s.customer || s.work || s.workers.some((w) => w.name.trim())))
          .map(({ uid: _uid, aid, ...rest }) => ({ ...rest, aid: aid!, fileName: it.fileName, savedAt: now })),
      );
      archivePut(records).catch(() => setNotice('記録(検索用)の保存に失敗しました。'));
    }, 400);
    return () => clearTimeout(t);
  }, [items, loaded]);

  const resetAll = () => {
    if (!window.confirm('入っている写真と、読み取り結果・修正内容を、すべて消して最初からにします。よろしいですか?')) return;
    stop.current = true;
    queue.current = [];
    items.forEach((it) => it.url && URL.revokeObjectURL(it.url));
    setItems([]);
    setSelectedId(null);
    setNotice('');
    void clearAll().catch(() => undefined);
  };

  const addFiles = (files: FileList | File[] | null) => {
    const all = [...(files ?? [])].filter((f) => f.type.startsWith('image/'));
    const list = all.slice(0, MAX_FILES_PER_ADD);
    if (list.length === 0) {
      if (files && files.length > 0) setNotice('画像ファイルだけ読み取れます。');
      return;
    }
    setNotice(all.length > list.length ? `一度に入れられるのは${MAX_FILES_PER_ADD}枚までです。先頭の${MAX_FILES_PER_ADD}枚だけ読み取ります。残りは、読み取りが終わってから入れてください。` : '');
    const added: Item[] = list.map((f) => ({ id: nextId.current++, kind: 'photo', fileName: f.name, url: URL.createObjectURL(f), file: f, status: 'wait', slips: [] }));
    setItems((cur) => [...cur, ...added]);
    setSelectedId((cur) => cur ?? added[0].id);
    added.forEach((it, i) => void putFile(it.id, list[i]).catch(() => setNotice('この端末への保存に失敗しました(更新すると、この写真は消えます)。')));
    added.forEach((it, i) => queue.current.push({ id: it.id, run: () => readSlipPhoto(list[i]) }));
    void drain();
  };

  const addText = () => {
    const t = text.trim();
    if (!t) return;
    const it: Item = { id: nextId.current++, kind: 'text', fileName: t.slice(0, 20).replace(/\s+/g, ' '), url: '', sourceText: t, status: 'wait', slips: [] };
    setItems((cur) => [...cur, it]);
    setText('');
    setNotice('');
    queue.current.push({ id: it.id, run: () => readSlipText(t) });
    void drain();
  };

  const addManual = () => {
    const it: Item = { id: nextId.current++, kind: 'manual', fileName: '手入力', url: '', status: 'done', slips: draft([emptyOcrSlip(manualIssuer)]) };
    setItems((cur) => [...cur, it]);
    setSelectedId(it.id);
  };

  const allSlips = items.flatMap((it) => it.slips);
  const selected = items.find((it) => it.id === selectedId) ?? null;

  // 一覧形式の CSV(1行=1人。管制表用とは別に、控えとして残す用)
  const downloadAll = () => {
    const rows = listRows(allSlips);
    const head = LIST_COLUMNS;
    const url = URL.createObjectURL(new Blob([toCsv(rows, head)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `伝票一覧.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // 名簿・元請の登録がないので、「名簿にありません」「登録済みの元請にありません」の警告は出さない
  const warningsOf = (s: OcrSlip) => checkSlip(s, [], []).filter((w) => !(w.field === 'worker' && w.message.includes('名簿にありません')));

  // ページをスクロールして次の伝票に移ったら、左の写真も、いま見ている伝票に合わせる。
  useEffect(() => {
    const onScroll = () => {
      for (const el of document.querySelectorAll<HTMLElement>('[data-item-id]')) {
        if (el.getBoundingClientRect().bottom > 120) {
          const id = Number(el.dataset.itemId);
          setSelectedId((cur) => (cur === id ? cur : id));
          break;
        }
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // 別ウィンドウの拡大表示を、いま選んでいる伝票に合わせる(開いているあいだ、切り替えに追従する)。
  const paintZoom = () => {
    const w = zoomWin.current;
    if (!w || w.closed) return;
    const d = w.document;
    d.title = selected ? `拡大: ${selected.fileName}` : '拡大';
    d.body.style.cssText = 'margin:0;background:#222;';
    d.body.textContent = '';
    if (selected?.kind === 'photo') {
      const img = d.createElement('img');
      img.src = selected.url;
      img.style.cssText = 'display:block;max-width:none;width:100%;';
      img.title = 'クリックで幅いっぱい/原寸を切り替え';
      img.onclick = () => { img.style.width = img.style.width === '100%' ? 'auto' : '100%'; };
      d.body.appendChild(img);
    } else if (selected?.kind === 'text') {
      const pre = d.createElement('pre');
      pre.style.cssText = 'margin:0;padding:16px;color:#fff;white-space:pre-wrap;font-size:18px;';
      pre.textContent = selected.sourceText ?? '';
      d.body.appendChild(pre);
    }
  };
  const openZoom = () => {
    if (!zoomWin.current || zoomWin.current.closed) {
      zoomWin.current = window.open('', 'slip-reader-zoom', 'width=1000,height=900,resizable=yes,scrollbars=yes');
      if (!zoomWin.current) {
        setNotice('別ウィンドウを開けませんでした。ブラウザのポップアップを許可してください。');
        return;
      }
    }
    paintZoom();
    zoomWin.current.focus();
  };
  useEffect(paintZoom); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { zoomWin.current?.close(); }, []);

  return (
    <div
      className={`reader${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
    >
      <header className="head">
        <h1>KAKUNIN</h1>
        <div className="head-btns">
          {who && <span className="me" title="更新履歴には、この名前で出ます">{who}</span>}
          {view === 'work' ? (
            <>
              <button className="btn-secondary" onClick={() => setView('history')}>📚 記録を検索</button>
              <button className="btn-secondary" onClick={() => setView('log')}>🕘 更新履歴</button>
            </>
          ) : (
            <button className="btn-secondary" onClick={() => setView('work')}>← 作業に戻る</button>
          )}
          {view === 'work' && items.length > 0 && <button className="btn-secondary" onClick={resetAll}>🗑 全部消して最初から</button>}
          <button className="btn-secondary" onClick={onLogout}>合言葉を入れ直す</button>
        </div>
      </header>
      {view === 'history' && <History />}
      {view === 'log' && <ActivityLog me={who} onUnauthorized={onLogout} />}
      <div hidden={view !== 'work'}>
      <p className="hint">
        写真を入れる・文字を貼る・手で打つのどれでも、確認・修正して、管制表用や一覧のCSVにできます。途中経過と、読み取った伝票の記録は、この端末のブラウザに自動で残ります(サーバーには送りません)。更新しても続きから再開でき、「📚 記録を検索」で年月日・元請・隊員から探せます。共用のパソコンでは、使い終わったら記録も消してください。
        <strong> AI の読み取りは間違うことがあります。</strong>必ず写真と見比べて直してください(黄色の表示は要確認です)。
      </p>
      <div className="drop">
        <div>📥 ここに伝票の写真をドラッグ＆ドロップ(1回に50枚まで・あとから追加もできます。読み取りは1分に約20枚)</div>
        <label className="btn-secondary file-btn">
          写真を選ぶ・撮る
          <input type="file" accept="image/*" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
        </label>
        <select value={manualIssuer} onChange={(e) => setManualIssuer(e.target.value as SlipIssuer)} aria-label="手入力の発行元">
          <option value="GLS">GLS</option>
          <option value="SMC">SMC</option>
        </select>
        <button className="btn-secondary" onClick={addManual}>＋ 手入力で行を追加</button>
        {busy && <button className="btn-secondary" onClick={() => { stop.current = true; }}>読み取りを止める</button>}
      </div>
      <details className="text-box">
        <summary>✍ LINE などの文字の報告から読み取る</summary>
        <textarea rows={4} value={text} placeholder="届いた報告の文字を貼り付けてください" onChange={(e) => setText(e.target.value)} />
        <button className="btn-primary" disabled={!text.trim()} onClick={addText}>テキストから読み取る</button>
      </details>
      {notice && <div className="notice">⚠ {notice}</div>}

      <div className="main">
        <div className="preview">
          {selected?.kind === 'photo' ? (
            <>
              <div className="bar">
                <span>{selected.fileName}</span>
                <button className="btn-secondary" onClick={openZoom}>🔍 別ウィンドウで拡大</button>
              </div>
              <img src={selected.url} alt={selected.fileName} />
            </>
          ) : selected?.kind === 'text' ? (
            <pre>{selected.sourceText}</pre>
          ) : (
            <div className="empty">{items.length === 0 ? '写真を入れると、ここに大きく表示されます。' : '右の一覧で伝票を選ぶと、ここに表示されます。'}</div>
          )}
        </div>
        <div className="list">
          {items.map((it) => (
            <div key={it.id} data-item-id={it.id} className={`item${it.id === selectedId ? ' selected' : ''}`} onClick={() => setSelectedId(it.id)}>
              <div className="title">
                【{KIND_LABEL[it.kind]}】{it.fileName}{' '}
                {it.status === 'wait' && '(待機中)'}
                {it.status === 'reading' && '(読み取り中…)'}
                {it.status === 'error' && <span className="warn">⚠ {it.error}</span>}
                {it.status === 'error' && runFor(it) && (
                  <button type="button" className="btn-secondary" onClick={(e) => { e.stopPropagation(); retry(it); }}>🔄 もう一度読み取る</button>
                )}
                {it.status === 'done' && it.slips.length === 0 && '(伝票が見つかりませんでした)'}
                <button type="button" className="btn-icon" title="この項目を除く" onClick={(e) => { e.stopPropagation(); removeItem(it.id); }}>×</button>
              </div>
              {it.slips.map((s) => {
                const warnings = warningsOf(s);
                const bad = (f: string) => (warnings.some((w) => w.field === f) ? ' bad' : '');
                const set = (p: Partial<DraftSlip>) => patchSlip(s.uid, p);
                return (
                  <fieldset key={s.uid} className={`slip${s.issuer === 'other' ? ' other' : ''}`}>
                    <div className="row">
                      <label className="field small">
                        <span>発行元</span>
                        <select className={bad('issuer')} value={s.issuer} onChange={(e) => set({ issuer: e.target.value as SlipIssuer })}>
                          {(Object.keys(ISSUER_LABEL) as SlipIssuer[]).map((k) => <option key={k} value={k}>{ISSUER_LABEL[k]}</option>)}
                        </select>
                      </label>
                      <label className="field small">
                        <span>日付</span>
                        <input className={bad('date')} type="date" value={s.date} onChange={(e) => set({ date: e.target.value })} />
                      </label>
                      <label className="field">
                        <span>お客様名(契約先・元請)</span>
                        <input className={bad('customer')} value={s.customer} onChange={(e) => set({ customer: e.target.value })} />
                      </label>
                    </div>
                    <label className="field">
                      <span>工事名・件名</span>
                      <input value={s.work} onChange={(e) => set({ work: e.target.value })} />
                    </label>
                    <div className="row">
                      <label className="field">
                        <span>場所</span>
                        <input value={s.place} onChange={(e) => set({ place: e.target.value })} />
                      </label>
                      <label className="field">
                        <span>業務内容(規制・保安など)</span>
                        <input value={s.duty} onChange={(e) => set({ duty: e.target.value })} />
                      </label>
                    </div>
                    <div className="row">
                      <label className="field small">
                        <span>開始</span>
                        <input className={bad('time') + bad('hours')} type="time" value={s.startTime} onChange={(e) => set({ startTime: e.target.value })} />
                      </label>
                      <label className="field small">
                        <span>終了</span>
                        <input className={bad('hours')} type="time" value={s.endTime} onChange={(e) => set({ endTime: e.target.value })} />
                      </label>
                      <label className="field small">
                        <span>休憩(h)</span>
                        <input className={bad('hours')} value={s.breakHours} onChange={(e) => set({ breakHours: e.target.value })} />
                      </label>
                      <label className="field small">
                        <span>実働(h)</span>
                        <input className={bad('hours')} value={s.actualHours} onChange={(e) => set({ actualHours: e.target.value })} />
                      </label>
                      <label className="field small">
                        <span>残業(h)</span>
                        <input value={s.overtimeHours} onChange={(e) => set({ overtimeHours: e.target.value })} />
                      </label>
                      <label className="field small">
                        <span>伝票No.</span>
                        <input value={s.slipNo} onChange={(e) => set({ slipNo: e.target.value })} />
                      </label>
                      <span className="daynight">昼夜: {dayNightOf(s.startTime)}</span>
                    </div>
                    <div className="workers">
                      <span>作業員(名前 / 作業内容)</span>
                      {s.workers.map((w, wi) => (
                        <div key={wi} className="row">
                          <input value={w.name} onChange={(e) => set({ workers: s.workers.map((x, j) => (j === wi ? { ...x, name: e.target.value } : x)) })} />
                          <input value={w.task} placeholder={s.duty} onChange={(e) => set({ workers: s.workers.map((x, j) => (j === wi ? { ...x, task: e.target.value } : x)) })} />
                          <button type="button" className="btn-icon" title="この行を消す" onClick={() => set({ workers: s.workers.filter((_, j) => j !== wi) })}>×</button>
                        </div>
                      ))}
                      <button type="button" className="btn-secondary" onClick={() => set({ workers: [...s.workers, { name: '', task: '' }] })}>+ 作業員を追加</button>
                    </div>
                    <label className="field">
                      <span>備考</span>
                      <input value={s.remarks} onChange={(e) => set({ remarks: e.target.value })} />
                    </label>
                    {warnings.length > 0 && (
                      <ul className="warnings">
                        {warnings.map((w, i) => <li key={i}>⚠ {w.message}</li>)}
                      </ul>
                    )}
                    <div className="actions">
                      <button type="button" className="btn-secondary" onClick={() => removeSlip(s.uid)}>この伝票を除く</button>
                    </div>
                  </fieldset>
                );
              })}
            </div>
          ))}
          {items.length === 0 && <div className="empty">まだ何も入っていません。上のドロップ欄に写真を入れるか、「＋ 手入力で行を追加」を押してください。</div>}
        </div>
      </div>

      {allSlips.length > 0 && (
        <footer className="foot">
          <div className="out">
            <strong>一覧(控え用)</strong>
            <span>伝票 {allSlips.length}枚</span>
            <button className="btn-primary" onClick={downloadAll}>一覧CSVを保存</button>
          </div>
          <Outputs slips={allSlips} unsetLabel="GLS・SMC 以外の" />
        </footer>
      )}
      </div>
    </div>
  );
}
