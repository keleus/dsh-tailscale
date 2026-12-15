# Tailscale P2P

在 DeepSeek Harness 内通过内置用户态 `tsnet` 建立多设备 P2P 远程控制，无需系统 VPN 客户端、不创建全局虚拟网卡、不修改系统 DNS。

> **权限提示**：配对授权即授予完整的 DSH 远程控制权限（查看项目与会话、收发消息、新建/取消会话、回答问题以及审批工具执行），请仅授权你信任的设备。

## 功能亮点

- **应用内轻量入网与出站开关**：内置用户态 `tsnet` 协议栈，默认开启「通过内置 tsnet 出站连接其他节点」并自动识别 `.ts.net` / Tailscale IP 地址，无需系统 Tailscale 或 MagicDNS 即可直连其他节点，也可随时在设置中关闭出站。
- **签名认证与持久配对**：每次配对生成独立 Ed25519 密钥对并校验时间戳、防重放随机数与 Tailnet 节点 ID；配对数据以 AES-256-GCM 加密保存在 `$DSH_HOME/tailscale/pairing/`，重启或更新插件后自动恢复，无需重复审批。
- **左侧多设备目录树**：左侧栏按「设备 → 项目 / 无项目 → 会话」层级展示远程设备，支持实时待审批提示、离线后台自动重连及手动暂停/解除配对。
- **免费 HTTPS 引导**：默认要求 Tailscale 自动 HTTPS（`:443`）；如未开启，插件引导前往 [Tailscale DNS 设置页](https://login.tailscale.com/admin/dns) 免费开启 MagicDNS 与 HTTPS Certificates（也可显式取消 HTTPS 选项以 WireGuard 承载 `:80`）。

## 快速上手

1. 在两台设备的 **设置 → Tailscale P2P** 点击 **登录 Tailscale** 完成授权。
2. 在被控端点击 **开启远控**（可选生成 16–128 位配对码保护）。
3. 在控制端选择发现的节点或输入地址发起申请，在被控端核对来源与 6 位核对码后点击 **允许控制**。
4. 授权完成后，即可在控制端左侧栏查看并操控远端项目、会话与审批请求，随时可在被控端撤销授权。

## 可选：局域网 HTTPS 直连

无需登录 Tailscale 时，可在插件配置中指定本机内网 IP、端口及受 Node.js 信任的 PEM 证书与私钥：

```yaml
directOrigin: https://192.168.1.50:8443
directCertFile: /absolute/path/to/server-chain.pem
directKeyFile: /absolute/path/to/server-key.pem
```

配置后在设置页生成 16–128 位独立配对码并开启局域网远控，控制端保存该 HTTPS 地址并输入配对码即可完成配对。
