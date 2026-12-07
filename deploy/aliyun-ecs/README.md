# EasyRemote 阿里云 ECS 公网专线 + Coturn P2P 穿透部署指南

包含三个联动容器：
- `easyremote-relay`：信令调度、零 UDP TCP 视频/控制中转、无线副屏移动端页面及 TURN 临时凭证签发
- `caddy`：自动申请 HTTPS/TLS 证书，提供 `wss://` 加密 WebSocket 入口
- `coturn`：标准 RFC TURN/STUN NAT 穿透服务（基于 `--static-auth-secret` 临时 HMAC 凭证，防止被盗用）

## 阿里云安全组放行端口
- **TCP**: `80`, `443`, `3478`, `5349`
- **UDP**: `3478`, `49152-65535`

## 一键启动
```bash
cd deploy/aliyun-ecs
cp .env.example .env
# 修改 EASYREMOTE_DOMAIN 与两个密钥后执行：
bash deploy.sh
```
然后在 EasyRemote 客户端「设置 -> 网络 -> 专线节点」填入 `wss://<你的域名>`、Token 和 `turn:<你的域名>:3478` 即可一键切换与测速。

## TURN over TLS（零 UDP 客户端）
开了 TUN 代理（Clash / mihomo / sing-box 等）的电脑处于"零 UDP"模式，跨网会话只能用 `turns:` 或 `turn:?transport=tcp` 的 TURN；服务端不下发这两种地址时，会话直接退到 WS 中转。

1. 给 coturn 配 TLS 证书：在 `turnserver.conf`（或 `docker-compose.nginx.yml` 的 coturn 命令）里启用 `cert=` / `pkey=`，证书域名与客户端连接的域名一致。可以复用 Caddy 或 Nginx 为本域名申请的证书。
2. 安全组放行 TCP `5349`（或你选的 TLS 端口）。
3. 在 `.env` 写入 `EASYREMOTE_TURN_TLS_PORT=5349`；`EASYREMOTE_TURN_URL` 用裸 IP 时再写 `EASYREMOTE_TURN_TLS_HOST=<证书域名>`。

配置后 `/api/v1/ice/credentials` 会在原有 `turn:` 地址之外同时下发 `turn:<host>:3478?transport=tcp` 与 `turns:<host>:5349?transport=tcp`；不写 `EASYREMOTE_TURN_TLS_PORT` 时下发内容与原来完全一样。CN2 节点用 `EASYREMOTE_CN2_TURN_TLS_PORT` / `EASYREMOTE_CN2_TURN_TLS_HOST`，`EASYREMOTE_EXTRA_RELAYS_JSON` 的节点用 `tlsPort` / `tlsHost` 字段。
