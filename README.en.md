<div align="center">

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-lockup-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-lockup-light.png" />
  <img src="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-lockup-light.png" alt="Polaris Remote" width="320" />
</picture>

<br /><br />

**Open-Source, Ultra-Low-Latency Remote Desktop & Developer Workstation**

*True 4K Hardware Streaming · Dual-Stack P2P & Multi-Relay · Built-In Dev Workbench*

<p>
  <a href="./README.md">简体中文</a> &nbsp;/&nbsp; <strong>English</strong>
</p>

<p>
  <a href="https://github.com/ehomekevin/polaris-remote/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/ehomekevin/polaris-remote/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=9CC2FF&label=CI&labelColor=13151A" alt="CI Status" />
  </a>
  <a href="https://github.com/ehomekevin/polaris-remote/releases">
    <img src="https://img.shields.io/badge/release-v1.0.9-5E97FF?style=flat-square&logo=apple&logoColor=F4F5F7&labelColor=13151A" alt="Version v1.0.9" />
  </a>
  <img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Web-1C1F26?style=flat-square&labelColor=13151A" alt="Platform macOS Web" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-059669?style=flat-square&labelColor=13151A" alt="MIT License" />
  </a>
  <a href="https://x.com/Egg_2rich">
    <img src="https://img.shields.io/badge/X-@Egg__2rich-0C0D10?style=flat-square&logo=x&logoColor=F4F5F7&labelColor=13151A" alt="X @Egg_2rich" />
  </a>
</p>

<p>
  <a href="https://polaris-remote.pages.dev"><strong>Official Website</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/ehomekevin/polaris-remote/releases/latest/download/Polaris-macOS-arm64.dmg"><strong>Download macOS (.dmg)</strong></a> &nbsp;·&nbsp;
  <a href="#key-capabilities">Capabilities</a> &nbsp;·&nbsp;
  <a href="#why-polaris">Comparison</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#self-hosting">Self-Hosting</a> &nbsp;·&nbsp;
  <a href="#roadmap">Roadmap</a> &nbsp;·&nbsp;
  <a href="https://x.com/Egg_2rich">X (@Egg_2rich)</a>
</p>

<br />

<img src="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-hero-preview.png" alt="Polaris Remote Obsidian Workstation Console" width="100%" />

<sub>Obsidian Titanium Console · Native 4K / 120Hz Hardware Streaming, Live Telemetry, Multi-Display Topology & Developer Tools</sub>

</div>

<br />

---

## Key Capabilities

**Polaris Remote** (**北极星 Polaris**) unifies native macOS hardware video capture, low-latency browser decoding, proxy-safe dual-stack P2P, and remote developer tooling inside a fully self-hostable codebase with zero vendor lock-in.

> **Open-Source Community Edition**: This MIT repository contains the complete self-hostable core engine for self-hosting and custom builds, using device codes, signaling tokens, and LAN/dual-stack P2P (without the hosted commercial account system).

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Native 4K Hardware Media Engine</h4>
      <ul>
        <li><strong>Zero-Copy Hardware Pipeline</strong>: Swift <code>ScreenCaptureKit</code> + <code>VideoToolbox</code> H.264/HEVC encoding for true 4K / HiDPI desktop streaming.</li>
        <li><strong>WebCodecs & WebGL2 Playback</strong>: Hardware-accelerated decoding with <code>WebGL2 CAS</code> sharpening and <code>AudioWorklet</code> PCM output.</li>
        <li><strong>Idle Bandwidth Saver</strong>: <code>dirtyRects</code> still-frame skipping (<code>--still-skip</code>) plus a 350ms audio silence gate cut relay usage dramatically.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>Dual-Stack NAT Traversal & Resilience</h4>
      <ul>
        <li><strong>Proxy-Safe ICE Filtering</strong>: Permits global IPv6 (<code>2xxx:</code>/<code>3xxx:</code>) and Tailscale/EasyTier CGNAT (<code>100.64.0.0/10</code>) while blocking TUN Fake-IPs (<code>198.18/19</code>).</li>
        <li><strong>Weak-Network Recovery</strong>: Automatic <code>ICE Restart</code> on drops, dedicated unordered <code>MOUSE_MOVE_CHANNEL</code>, and AIMD soft-BWE bitrate adaptation.</li>
        <li><strong>Multi-Tier & BYO TURN</strong>: Combine Cloudflare Realtime TURN, self-hosted <code>coturn</code> pools, or custom third-party ICE JSON directly in Settings.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>Built-In Developer Workbench</h4>
      <ul>
        <li><strong>Isolated Remote Chrome (CDP)</strong>: Headless browser streaming with Held-ACK sliding-window backpressure—no fighting over the host mouse.</li>
        <li><strong>Binary TCP Port Tunneling</strong>: Auto-discovers listening remote dev ports and forwards them over raw binary WebSockets.</li>
        <li><strong>Persistent PTY & Wireless Display</strong>: Native Rust PTY daemon (with <code>tmux</code> fallback), bidirectional file transfer, and a view-only iPad / phone second screen.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>Zero-Trust Security & Atomic Updates</h4>
      <ul>
        <li><strong>Encrypted Local Vault</strong>: Device-code / signaling-token access control; tokens, unlock passwords, and TURN secrets remain sealed in local <code>secrets.enc</code>.</li>
        <li><strong>Privacy & Focus Controls</strong>: Remote privacy curtain, auto-lock on disconnect, OS-level always-on-top PiP window, and guided permission checks.</li>
        <li><strong>Ed25519 + Apple Notarization</strong>: Anti-downgrade signed manifests, HTTP <code>Range</code> resume, and <code>codesign</code> Team ID enforcement.</li>
      </ul>
    </td>
  </tr>
</table>

---

## Why Polaris

| Capability | Commercial Remote Apps | Traditional VNC / RDP | **Polaris Remote** |
| :--- | :--- | :--- | :--- |
| **4K & High-FPS Cost** | Often gated behind paid tiers | Software encode, heavy CPU at Retina/4K | **Native `ScreenCaptureKit` + `VideoToolbox` 4K** |
| **Mesh & IPv6 Traversal** | Locked to vendor relay servers | Manual port-forwarding or external VPN | **LAN + IPv6 + Tailscale direct P2P with Fake-IP guard** |
| **Relay Extensibility** | Closed proprietary infrastructure | No built-in TURN orchestration | **Free Cloudflare TURN / Self-hosted Coturn / BYO JSON** |
| **Developer Tooling** | Screen sharing only | No integrated dev tunnels or CDP | **Binary TCP tunnel + Port Scanner + CDP Chrome + Rust PTY** |
| **Data Sovereignty** | Closed backend & telemetry | No signed self-hosted auto-updates | **100% self-hostable · Encrypted vault · Ed25519 updates** |

---

## Architecture

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#13151A', 'primaryTextColor': '#F4F5F7', 'primaryBorderColor': '#5E97FF', 'lineColor': '#64748B', 'secondaryColor': '#0C0D10', 'tertiaryColor': '#1C1F26', 'clusterBkg': '#0C0D10', 'clusterBorder': '#2A2F3A' }}}%%
flowchart LR
  subgraph Ctrl["Controller · Electron 35 / Web"]
    UI["React 19 UI · WebGL2 CAS · WebCodecs"]
    TUN_C["Binary Port Tunnel · Remote Chrome · PTY"]
  end

  subgraph Signal["Signaling & Control Plane"]
    SIG["Node.js 22 Signaling / CF Workers DO"]
    OSS["Ed25519 Manifest / Aliyun OSS Backup"]
  end

  subgraph Path["Adaptive Transport · L1 → L3 Fallback"]
    L1["L1 · LAN / IPv6 / Tailscale Direct P2P"]
    L2["L2 · Cloudflare Realtime / BYO TURN"]
    L3["L3 · Self-Hosted Coturn Pool & WS TCP"]
  end

  subgraph Host["Controlled Host · macOS Native"]
    NAT["Swift ScreenCaptureKit + VideoToolbox"]
    INP["ObjC++ CGEvent Injection & Virtual Display"]
    SUB["Port Scanner / Chrome CDP / Rust PTY"]
  end

  UI <-->|"Signaling / ICE"| SIG
  SIG -.->|"Manifest / Ops"| OSS
  UI <-->|"WebRTC + 5 DataChannels"| Path
  Path <-->|"4K HW Video + Mouse Channel"| NAT
  Path <-->|"Input / Clipboard / Files"| INP
  TUN_C <-->|"/api/v1/tunnel-ws"| SUB
```

| Layer | Implementation |
| :--- | :--- |
| **Desktop & UI** | Electron 35 · React 19 · TypeScript · Tailwind CSS v4 · WebCodecs / WebGL2 |
| **macOS Native Engine** | Swift (`ScreenCaptureKit` / `VideoToolbox`) · Objective-C++ Node Addon (`ApplicationServices` / `IOKit`) |
| **Developer Subsystems** | Rust PTY Daemon (`portable-pty` + `alacritty_terminal`) · Chrome CDP Screencast · Binary TCP Tunnel |
| **Signaling Backend** | Node.js 22 · SQLite WAL · `ws` · Optional Cloudflare Workers + Durable Objects (`SQLite`) |
| **NAT & Media Relay** | `coturn` Docker · Cloudflare Realtime TURN · User-supplied BYO TURN/STUN |

---

## Quick Start

### Prerequisites

- **Node.js** `>= 20` (**Node 22** recommended)
- **macOS** with Xcode Command Line Tools (`xcode-select --install`) to build native Swift/ObjC++ components

### Install, Run & Test

```bash
# 1. Clone and install dependencies
git clone https://github.com/ehomekevin/polaris-remote.git
cd polaris-remote
npm install

# 2. Build macOS native media & input helpers (on macOS)
npm run build:native

# 3. Start signaling server (:9446) + Vite Web UI (:5173), or Electron desktop app
npm run dev
npm run electron:dev

# 4. Build & run contract regression suite
npm run build
npm run test:contracts
```

---

## Self-Hosting

<details>
<summary><strong>Option A · Docker + Existing Host Nginx (Recommended)</strong></summary>

See [deploy/aliyun-ecs/.env.example](./deploy/aliyun-ecs/.env.example), [deploy/aliyun-ecs/docker-compose.nginx.yml](./deploy/aliyun-ecs/docker-compose.nginx.yml), and [deploy/aliyun-ecs/nginx-easyremote.conf](./deploy/aliyun-ecs/nginx-easyremote.conf):

1. Copy `.env.example` to `.env` and configure `EASYREMOTE_DOMAIN`, `EASYREMOTE_PUBLIC_IP`, `EASYREMOTE_AUTH_TOKEN`, and `EASYREMOTE_TURN_SECRET`.
2. Update your domain and TLS paths in `nginx-easyremote.conf`, then reload Nginx.
3. Start the signaling + quota-protected `coturn` stack:
   ```bash
   docker compose --env-file .env -f deploy/aliyun-ecs/docker-compose.nginx.yml up -d --build
   ```

</details>

<details>
<summary><strong>Option B · Scale Out Dedicated Regional Coturn Relays</strong></summary>

Deploy standalone regional `coturn` nodes via [deploy/relay-node/docker-compose.coturn.yml](./deploy/relay-node/docker-compose.coturn.yml) and register them in `.env` using `EASYREMOTE_CN2_TURN_URL` / `EASYREMOTE_CN2_TURN_SECRET` or `EASYREMOTE_EXTRA_RELAYS_JSON`.

</details>

<details>
<summary><strong>Option C · Cloudflare Workers Edge Signaling</strong></summary>

Deploy globally distributed Durable Object signaling without managing a VM—see [deploy/cloudflare-edge/README.md](./deploy/cloudflare-edge/README.md):

```bash
cd deploy/cloudflare-edge
npm install
npx wrangler login
npx wrangler secret put EASYREMOTE_AUTH_TOKEN
npm run deploy
```

</details>

<details>
<summary><strong>Option D · Zero-Server BYO Free Third-Party TURN</strong></summary>

Paste any Cloudflare Realtime TURN, Metered Open Relay, or standard ICE JSON / `turn:` list under **Settings → Network → Third-Party Relay Pool**—sealed locally in `secrets.enc` and verified via live `RTCPeerConnection` probing.

</details>

<details>
<summary><strong>Option E · Release Notarization, Ed25519 Auto-Updates & OSS Backups</strong></summary>

No signing identities, Team IDs, domains, or Ed25519 private keys are stored in this repository. Configure release metadata outside the repo in `~/.polaris-release/release.env` (see [docs/versioning.md](./docs/versioning.md)):

```bash
npm run release:keygen -- --write-pubkey
npm run release:bump -- patch
npm run release:ship            # Dry-run preflight
npm run release:ship -- --yes   # Build, Apple-notarize, upload & publish signed manifest
```

</details>

---

## Roadmap

- [x] macOS `ScreenCaptureKit` + `VideoToolbox` true 4K/HEVC hardware capture & silence gate
- [x] Obsidian Dark & Alabaster Light dual theme, OS-level always-on-top PiP, multi-device tabs
- [x] Proxy-safe IPv6/Tailscale P2P, automatic `ICE Restart`, unordered `MOUSE_MOVE_CHANNEL` & soft-BWE
- [x] Binary TCP port tunneling, remote dev port discovery, headless Chrome CDP & Rust PTY
- [x] Ed25519 signed auto-updates, multi-tier TURN pool & BYO TURN verification
- [ ] Windows native capture / Win32 `SendInput` daemon & installer pipeline
- [ ] Linux (X11 / Wayland / Portal) capture, input & clipboard integration
- [ ] Multi-monitor hardware virtual display topology enhancements

---

## Documentation Index

| Document | Description |
| :--- | :--- |
| [README.md](./README.md) | 简体中文首页文档（Chinese Documentation） |
| [docs/versioning.md](./docs/versioning.md) | Semantic Versioning, `CFBundleVersion` mapping & release pipeline |
| [deploy/aliyun-ecs/README.md](./deploy/aliyun-ecs/README.md) | Host Nginx + Coturn ports & firewall guide |
| [deploy/cloudflare-edge/README.md](./deploy/cloudflare-edge/README.md) | Cloudflare Workers & Durable Objects deployment |
| [.github/CONTRIBUTING.md](./.github/CONTRIBUTING.md) | Contribution guidelines, testing & privacy gate checklist |

---

<div align="center">

Maintained by <a href="https://x.com/Egg_2rich"><strong>@Egg_2rich</strong></a> &nbsp;·&nbsp; <a href="https://github.com/ehomekevin/polaris-remote/issues/new?template=bug_report.yml">Report Bug</a> &nbsp;·&nbsp; <a href="https://github.com/ehomekevin/polaris-remote/issues/new?template=feature_request.yml">Request Feature</a> &nbsp;·&nbsp; <a href="./.github/CONTRIBUTING.md">Contributing</a> &nbsp;·&nbsp; <a href="./LICENSE">MIT License</a>

</div>
