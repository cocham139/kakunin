-- 更新履歴(サーバーが見える操作だけ)。合言葉そのもの・伝票の中身・写真は入れない。
-- who は「人1」「人2」(APP_PASSCODE の並び順の番号)。90日たった行は毎日の定期処理で消す。
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,   -- 日時(ミリ秒)
  who TEXT NOT NULL,     -- 表示名(人1 など)
  action TEXT NOT NULL,  -- 操作(ログイン / AI読み取り / 読み取り失敗 など)
  detail TEXT NOT NULL DEFAULT ''  -- 補足(写真 / 文字、失敗の理由)。中身は入れない
);
CREATE INDEX IF NOT EXISTS activity_log_at ON activity_log (at);
