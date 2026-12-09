# 風聲（第二版）

《風聲》108 張版本的網頁實作：3D 牌桌、雲端遊戲伺服器、3–9 人連線或單機對戰 AI。
網站內的「遊玩說明」「規格書」兩個按鈕有完整說明（也在 `src/client/docs/`）。

第一版（P2P）：https://zhuo6405.github.io/fengsheng-web/

## 架構

- 前端：React + Three.js（@react-three/fiber），`src/client/`
- 伺服器：Cloudflare Worker + Durable Objects（每個邀請碼一個房間），`src/server/worker.ts`
- 規則引擎與 AI（前後端共用）：`src/engine/`、`src/ai/`、`src/llm/`、`src/shared/`

## LLM 玩家

電腦補位可以交給語言模型（Workers AI）推理、出牌、在聊天室說話，程式在 `src/llm/`：

- `options.ts`：把合法動作列成編號選項，決定哪些時機要問模型
- `prompt.ts`：規則摘要、說話風格、桌面狀況、提示詞版本（v1–v3）
- `brain.ts`：呼叫模型、檢查 JSON、重問一次、失敗時交回規則式 AI

模型在 `wrangler.jsonc` 的 `LLM_MODEL` 設定。網址加 `?lab` 是實驗室頁面，可以逐步看提示詞與模型回覆。
本機開發（`npm run dev:server`）用 `wrangler.local.jsonc`，不連 Workers AI，改用隨機出牌的假模型測試流程。

## 開發

```bash
npm install
npm run build          # 先建置一次 dist（wrangler 需要）
npm run dev:server     # 本機遊戲伺服器 http://127.0.0.1:8787（也提供建置好的網頁）
npm run dev            # 前端熱更新 http://localhost:5173，/api 與 /ws 轉給 8787
npm test               # 規則測試 + AI 對戰
npx tsx scripts/server-smoke.ts   # 對本機伺服器打一整局
```

## 部署

推送到 `main` 後 GitHub Actions 會測試、建置並部署到 Cloudflare。需要在 repo 的
Settings → Secrets and variables → Actions 設定：

- `CLOUDFLARE_API_TOKEN`：Cloudflare 的 API Token（範本「Edit Cloudflare Workers」）
- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare 帳號 ID

選填（語音在擋 P2P 的網路也能通）：在 Cloudflare 建立 TURN 金鑰，再用
`npx wrangler secret put TURN_KEY_ID` 與 `npx wrangler secret put TURN_KEY_API_TOKEN` 設定。
