<p align="center">
  <img src="https://raw.githubusercontent.com/keleus/dsh-tailscale/main/icon.svg" alt="dsh-tailscale" width="84" height="84" />
</p>

<h1 align="center">dsh-tailscale</h1>

<p align="center">
  DeepSeek Harness (<code>dsh</code>) 嵌入式 Tailscale P2P 与授权式多设备远程控制插件<br/>
  <strong>无需安装系统 VPN 客户端 · 不创建全局虚拟网卡 · 不修改系统 DNS</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-tailscale"><img src="https://img.shields.io/npm/v/dsh-tailscale?color=0F62FE&label=npm" alt="npm version" /></a>
  <a href="https://github.com/keleus/dsh-tailscale/actions/workflows/ci.yml"><img src="https://github.com/keleus/dsh-tailscale/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="https://github.com/keleus/dsh-tailscale/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node >= 22" />
</p>

---

> **权限说明**：授权配对即授予对方完整的 DSH 远程控制权限（查看项目与会话、收发消息、新建/取消会话、回答问题及审批工具执行），请仅授权你信任的设备。

## 功能亮点

- **应用内轻量入网（无全局副作用）**：内置用户态 Go `tsnet` 协议栈，仅本插件的签名远控流量走 Tailscale P2P 通道，不接管本机其他网络，也不依赖系统 Tailscale 或系统 MagicDNS。
- **零门槛配对 + 非对称签名安全**：
  - Tailscale 模式下默认**免输配对码**——点击申请后，两端核对 6 位数字并在被控端一键「允许控制」即可完成配对；如需额外保护，也支持 8 位易读数字配对码（如 `4829-1735`）。
  - 底层每次配对自动生成独立 **Ed25519 非对称密钥对**，校验时间戳、防重放随机数与 Tailnet 节点 ID；配对数据以 **AES-256-GCM** 加密保存在 `$DSH_HOME/tailscale/pairing/`，重启或刷新插件自动恢复，无需重复审批。
- **左侧多设备目录树与审批转发**：左侧栏按「设备 → 项目 / 无项目 → 会话」层级展示远程设备，支持远程查看消息与工具输出、远程审批工具执行、离线后台自动重连（Tailnet 上线秒级唤醒 + 单次心跳抖动容错）。
- **内置出站开关与 `.ts.net` 自动识别**：默认开启「通过内置 `tsnet` 出站连接其他节点」并自动识别 `*.ts.net` / Tailscale IP 地址，避免无系统 Tailscale 时误走系统网络，也可在设置页随时关闭出站。
- **开箱即用多平台支持**：npm 发布包内置 macOS（Apple Silicon / Intel）、Linux（x64 / arm64）与 Windows（x64）预编译 sidecar，无需本地 Go 环境或 `postinstall` 脚本。

## 安装方式

### 方式一：通过 DSH 插件管理 / npm 安装（推荐）

在 DeepSeek Harness 客户端中打开 **设置 → 插件**，搜索或直接输入 npm 包名安装：

```text
dsh-tailscale
```

或使用 DSH 命令行安装：

```bash
dsh plugin --profile desktop install dsh-tailscale
# 如使用 Web 版则替换为 --profile web
```

### 方式二：通过 GitHub Release 离线包安装

前往 [GitHub Releases](https://github.com/keleus/dsh-tailscale/releases) 下载最新版本的 `dsh-tailscale-*.tgz`，在 DSH 插件管理中选择本地压缩包安装，或执行：

```bash
dsh plugin --profile desktop install ./dsh-tailscale-<version>.tgz
```

### 方式三：本地源码构建安装

如需自行修改源码或自行编译 Go sidecar（需要 Node.js >= 22、pnpm >= 11、Go >= 1.24）：

```bash
git clone https://github.com/keleus/dsh-tailscale.git
cd dsh-tailscale
pnpm install
pnpm run pack:plugin
```

打包产物位于 `dist/dsh-tailscale-*.tgz`，详细开发说明见 [CONTRIBUTING.md](https://github.com/keleus/dsh-tailscale/blob/main/CONTRIBUTING.md)。

## 快速上手

1. 在两台设备的 **设置 → Tailscale P2P** 点击 **登录 Tailscale** 并在浏览器完成授权。
2. 如 Tailnet 尚未开启自动 HTTPS（免费功能），按界面引导前往 [Tailscale DNS 设置页](https://login.tailscale.com/admin/dns) 开启 **MagicDNS** 与 **HTTPS Certificates**（也可取消强制 HTTPS，以 WireGuard 加密承载 `:80`）。
3. 在被控端点击 **开启远控**（默认免配对码，也可点击「随机生成 8 位码」开启额外保护）。
4. 在控制端节点列表中点击 **申请远程控制**，核对两端显示的 6 位核对码后，在被控端点击 **允许控制**。
5. 授权完成后，控制端左侧栏会自动展开对方的设备、项目与会话列表；随时可在被控端一键撤销授权。

## 局域网直连（无需登录 Tailscale）

如果两台设备位于同一局域网且不希望登录 Tailscale，无需配置任何证书或 YAML：

1. 在被控端的 **设置 → Tailscale P2P → 局域网直连** 点击 **开启局域网远控**，插件会自动检测内网 IP、生成本机自签名 TLS 证书并分配一个 **局域网 URL**（如 `https://192.168.1.50:54321`）与 **8 位数字配对码**（如 `4829-1735`）。
2. 在控制端填入该局域网 URL 和 8 位配对码，点击 **申请连接**；被控端右上角弹出授权提示，核对 6 位码后点击 **允许连接** 即可完成配对。
3. 首次配对后控制端会自动固定（Pin）对方的 TLS 证书指纹与 Ed25519 密钥，重启或重连时自动复用，无需再次输入配对码。

## License

[MIT](https://github.com/keleus/dsh-tailscale/blob/main/LICENSE) © keleus
