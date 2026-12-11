# Bilibili 公開影音 Worker

Cloudflare Worker 透過 Bilibili 的公開 HTTPS 介面查詢影片資料，並為 VRChat 播放器轉送官方媒體流。所有解析請求均為匿名，原有公開解析路由無需設定 Secrets。來源拒絕匿名存取、限制地區或未提供單檔點播時，Worker 會回傳錯誤。

## 播放入口

- `/player/?url=<BV號>&p=2&qn=64` 播放指定分 P，成功後 302 至本 Worker 的媒體路由。`p` 可省略以播放 P1。
- `/player/?url=<BV號>&p=2&cid=<CID>&qn=64` 同時核對兩者。存在 `cid` 時須符合公開分 P 清單。`qn` 是畫質請求，實際畫質取決於上游。
- `/api/video?text=<BV號>&p=2&qn=64` 回傳 JSON，包含頁碼、CID、片名、秒數和播放位址。
- `/proxy?url=<回傳的 CDN 網址>` 透傳 HTTP Range。每次重新導向均驗證 HTTPS 和 Bilibili 媒體 CDN。播放清單應儲存 `/player/` 入口，CDN 網址可能過期。
- 網域根目錄提供瀏覽器介面。點播使用瀏覽器原生播放器。直播格式相容性取決於用戶端。

VRChat 的 Public 與 Group Public 房間須在世界的 Video Player Allowed Domains 設定中加入部署網域。播放這類外部網域的訪客需啟用 Allow Untrusted URLs。

## 診斷

Worker 為每個實際請求到的 `view`、`pagelist` 和 `playurl` 階段記錄 `bilibili_public_api` 事件。欄位包含 `stage`、`httpStatus`、`bilibiliCode` 與 `failure`。無 HTTP 回應、無法取得數字代碼或階段成功時，各欄以 `null` 表示不適用。遇到拒絕立即停止解析。

`/api/video` 的上游失敗回應會附上同樣的 `diagnostic` 欄位。Cloudflare Workers Logs 可依事件名稱篩選。已停用自動呼叫記錄，避免把帶簽章的媒體查詢字串留在日誌。自訂事件只寫固定欄位，不包含網址、標頭或回應本文。

## 本機驗證

```bash
node --check index.js
npm ci
npm test
npm run test:multipart
```

測試透過模擬的 Bilibili API 與 CDN 執行。實際部署的版本可從 `/v` 查看。

原始專案為 [Yamada-Ryo4/bili-resolver](https://github.com/Yamada-Ryo4/bili-resolver)，授權見 [LICENSE](./LICENSE)。


## 固定槽位直連試驗

候選版 `20261210-001` 在原有解析路由之外加入一個獨立的直連入口。播放請求只回傳空正文的 `302 Location`，由用戶端向核准來源取得影片。兩套既有 VizVid 可先用原有網址欄測試一個槽位，並由原生播放核心負責房間同步。

| 路由 | 功能 |
| --- | --- |
| `GET/HEAD /play/{slot}.mp4` | 固定槽位 0 至 499，使用目前仍有效的媒體網址。 |
| `GET /state/{slot}` | 查詢槽位、可用狀態、內容識別與期限。 |
| `GET /direct/catalog` | 列出已建檔槽位與狀態。 |
| `PUT /direct/slots/{slot}` | 管理端登錄或更新同一媒體的短效 HTTPS 網址。 |

正式版本的 DIRECT_RELAY_ENABLED 設為 false。啟用前，須在 Wrangler 配置 DIRECT_RELAY_STORE 的 SQLite Durable Object 綁定，並建立 DirectRelayStore 類別的遷移。可針對核准的來源設定 `DIRECT_RELAY_ENABLED=true` 與 `DIRECT_RELAY_MEDIA_HOST`。管理端使用 `DIRECT_RELAY_ADMIN_TOKEN` Secret，傳入 `contentId`、`mediaUrl`、ISO UTC 格式的 `expiresAt`，以及選填的 `title` 和 `page`。若來源依授權契約輪替簽章，再設定 `DIRECT_RELAY_ROTATABLE_QUERY_KEYS`，限列會變動的簽章欄位。槽位固定媒體路徑與非簽章欄位的原始編碼及順序。續期需維持媒體總長度，以及來源曾提供的強 ETag。缺少強 ETag 時，應使用內容固定的媒體路徑。管理端用限時 HEAD 驗證來源的媒體標頭。用戶端每次播放或跳轉由媒體來源直接處理。

本機測試使用 `npm run test:direct-relay`。正式驗收需要在 VRChat Build & Test 檢查核准網域、AVPro 轉址、音畫、跳轉及多人同步。正式 Bilibili 來源核准後，才能提供收藏夾曲目的媒體網址。 [VRChat 影片規則](https://creators.vrchat.com/worlds/udon/video-players/) · [網域允許清單](https://creators.vrchat.com/worlds/udon/video-players/www-whitelist/)



### Unity 本機驗證（2026-12-11）

Unity 2022.3.22f1 在隔離 Play Mode 場景讀取自行生成的 8 秒 H.264 MP4。內建 VideoPlayer 跟隨跨埠 HTTP 302，解碼首幀後成功跳到 5.00 秒（第 20 幀）。UnityWebRequest 另外經同一轉址取得中段 65 個位元組，回應為 HTTP 206。測試使用本機回送伺服器，AVPro 與多人同步另需 VRChat 客戶端驗收。測試後重新載入 Beach 主場景，場景存檔雜湊與測試前一致。

