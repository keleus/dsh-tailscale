# 开发与构建指南

## 前置依赖

- Node.js >= 22 + `pnpm`
- Go >= 1.24（仅编译 `sidecar` 二进制时需要）

## 常用命令

```bash
pnpm install
pnpm run build        # 构建 TypeScript 插件与当前平台 Go tsnet sidecar
pnpm run pack:plugin  # 构建并打包为 dist/dsh-tailscale-0.1.0.tgz
pnpm run typecheck    # TypeScript 严格类型检查
pnpm run test         # 运行 Go 单元测试 + Node.js 集成测试
```

## 交叉编译其他平台 Sidecar

```bash
GOOS=linux GOARCH=amd64 pnpm run build:sidecar
GOOS=windows GOARCH=amd64 pnpm run build:sidecar
```

## 本地安装调试

```bash
dsh plugin --profile web add /path/to/dsh-tailscale/dist/dsh-tailscale-0.1.0.tgz
# 或安装本地目录
dsh plugin --profile web add file:/path/to/dsh-tailscale
```

## 配置项 (`cordis.patch.yml`)

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `hostname` | `string` | `dsh-<主机名>` | 在 Tailscale 控制台显示的节点名称 |
| `stateDir` | `string` | `$DSH_HOME/tailscale` | 持久化 `tsnet-state` 与插件配置的目录 |
| `controlUrl` | `string` | `""` | 自定义控制面地址（如自建 Headscale） |
| `autoStart` | `boolean` | `false` | DSH 启动时自动拉起已登录的内置 `tsnet` 节点 |
| `autoExpose` | `boolean` | `false` | 节点入网后自动暴露本机 DSH |
| `preferHttps` | `boolean` | `true` | 优先通过 `ListenTLS(":443")` 启用自动 HTTPS |
| `binaryPath` | `string` | 自动解析 `bin/` | 手动指定编译后的 sidecar 二进制路径 |
