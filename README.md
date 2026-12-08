# KAKUNIN(伝票読み取りの単体アプリ)

BANWARI の「伝票読み取り」だけを切り出した別アプリ。BANWARI 本体(`~/shift-map-app`)とは別フォルダ・別プロジェクトで、互いに影響しない。

## できること
- 伝票の写真(1回に50枚まで、読み取りは1分に約20枚・ドラッグ＆ドロップ・スマホで撮影)、LINE などの文字、手入力から読み取る
- 読み取り結果を画面で確認・修正(要確認は黄色)。失敗した行は「🔄 もう一度読み取る」
- 出力: 管制表用(GLS・SMC別)の「貼り付け用コピー」と CSV、一覧(控え用)の CSV

## 起動(ローカル)
1. `cd ~/slip-reader-app && npm install`
2. `.dev.vars.example` を `.dev.vars` にコピーし、`GEMINI_API_KEY`(Gemini のキー)と `APP_PASSCODE`(合言葉)を書く
3. `npm run dev` → http://localhost:5173 を開き、合言葉を入れる
   - 本番に近い形で見るなら `npm start`(ビルド + `wrangler dev`)

## 構成
- `src/` 画面(React + Vite + TypeScript)。`slipOcr.ts` は BANWARI 本体と同じ読み取りの定義・補正・出力処理(テスト付き)
- `worker/index.ts` サーバーの窓口(Cloudflare Worker)。`/api/check`(合言葉の確認)・`/api/gemini`(Gemini 呼び出し。モデルの順番待ち・時間切れ対応・1分20回まで)
- `npm test`(26件) / `npm run build`

## BANWARI 本体との違い
- ログイン(Supabase)なし → **合言葉**(`x-passcode`)だけ。権限(管理者・シフト担当)の区別もなし
- 保存なし: 伝票一覧・現場・名簿・元請けの登録は無し。結果はページを閉じると消える(CSV で持ち出す)
- 名簿・元請との照合の警告(「名簿にありません」等)は出さない。時間・日付・昼夜などの警告は同じ
- 写真の別ウィンドウ拡大は省略

## 公開(未実施)
`wrangler secret put GEMINI_API_KEY` / `wrangler secret put APP_PASSCODE` のあと `npm run deploy`。
