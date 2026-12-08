# 参与贡献 · Contributing to Polaris Remote

感谢关注 **北极星 Polaris**！欢迎任何形式的 Issue、文档完善与 Pull Request。

---

## 本地开发流程

```bash
git clone https://github.com/ehomekevin/polaris-remote.git
cd polaris-remote
npm install

# macOS 环境如需原生采集/键鼠注入请编译 native 组件
npm run build:native

# 编译 Rust PTY 终端主机（需安装 Rust 工具链，脚本通过 cargo build --release --locked 使用 Cargo.lock）
npm run build:terminal-host

# 启动开发服务端与前端
npm run dev
```

## 提交前必检项

1. **类型与构建验证**：
   ```bash
   npm run build
   ```
2. **契约与回归测试**（需先执行 `npm run build:terminal-host`）：
   ```bash
   npm run test:contracts
   ```
3. **如改动 Cloudflare Edge Worker**（`deploy/cloudflare-edge`）：
   ```bash
   cd deploy/cloudflare-edge
   npm install
   npm run typecheck
   ```
4. **隐私与安全卫生**：
   - 切勿在源码、测试用例、文档或截图中提交任何真实密钥、Token、签名证书、Team ID、私人域名或服务器 IP；
   - 发版及私有凭据请统一放在仓库外的 `~/.polaris-release/` 或本地加密存储中。

## Commit 规范建议

推荐使用简洁的 Conventional Commits 前缀：

- `feat(...)`: 新功能
- `fix(...)`: 缺陷修复
- `perf(...)`: 性能与弱网传输优化
- `docs(...)`: 文档与 GitHub 排版更新
- `chore(...)`: 工程配置、CI 与维护任务
