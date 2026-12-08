# EasyRemote Cloudflare Edge 信令与边缘中转节点

基于 **Cloudflare Workers + Durable Objects (SQLite + WebSocket Hibernation API)** 构建的全球边缘信令与零 UDP 流量中转节点。

## 部署步骤

1. 安装依赖并登录 Cloudflare：
   ```bash
   cd deploy/cloudflare-edge
   npm install
   npx wrangler login
   ```
2. （可选但推荐）配置鉴权密钥：
   ```bash
   npx wrangler secret put EASYREMOTE_AUTH_TOKEN
   ```
   如需由边缘节点签发自建 coturn 的 TURN 凭据：
   ```bash
   npx wrangler secret put EASYREMOTE_TURN_URL      # 例如 turn:turn.your.domain:3478
   npx wrangler secret put EASYREMOTE_TURN_SECRET   # coturn static-auth-secret
   # 可选：coturn 已配置 TLS 证书时，同时下发 turns: 与 turn:?transport=tcp，零 UDP 客户端跨网才能走 TURN
   npx wrangler secret put EASYREMOTE_TURN_TLS_PORT # 例如 5349
   npx wrangler secret put EASYREMOTE_TURN_TLS_HOST # 可选：TURN_URL 用裸 IP 时填证书域名
   ```
3. 一键部署上线：
   ```bash
   npm run deploy
   ```
4. 部署后获得类似 `https://easyremote-edge-relay.<your-subdomain>.workers.dev` 的域名（建议绑定自定义域名，提升国内访问稳定性）：
   - 在 EasyRemote 客户端「设置 -> 网络 -> 专线节点」填写 `wss://your-domain.com/ws` 及 Token 即可秒级切换至 Cloudflare 边缘专线。
