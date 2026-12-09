# Bilibili 公開影音 Worker

Cloudflare Worker 透過 Bilibili 的公開 HTTPS 介面查詢影片資料，並為 VRChat 播放器轉送官方媒體流。所有解析請求均為匿名，部署這個 Worker 無需設定 Secrets。來源拒絕匿名存取、限制地區或未提供單檔點播時，Worker 會回傳錯誤。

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
