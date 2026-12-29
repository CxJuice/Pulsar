# Pulsar

基于 ParaTranz 协议的桌面翻译工作台。软件ICON由GrakePCH绘制。

## 开发与构建

需要 Node.js 24.11+、Rust，以及目标平台的工具链（Windows 使用 MSVC，macOS 使用 Xcode 命令行工具）。

```text
npm install
npm run dev
npm run typecheck
cargo test --manifest-path service/Cargo.toml
npm run package
python scripts/package_portable.py
```

`npm run dev:web` 仅启动浏览器界面预览。`npm run package` 生成 Nuxt 静态资源和 Rust release 服务，并将它们包含到 Electron 应用中。

参阅[桌面应用审计与回归验证](docs/app-audit.md)，了解草稿恢复、项目和账号隔离、性能基准及本地验证步骤。

### GitHub Actions

[构建与发布](https://github.com/CxJuice/Pulsar/actions/workflows/build.yml) 在推送代码、版本标签和 Pull Request 时执行各平台测试、类型检查及源码构建。手动运行时额外打包以下版本，选中 `validate_only` 可只验证打包，不发布。

| 平台 | 架构 | 分发格式 |
| --- | --- | --- |
| Windows | x64 | 安装 EXE、便携 EXE、ZIP |
| macOS | Universal（Intel x64、Apple Silicon ARM64） | DMG、ZIP |
| Linux | x64、ARM64 | AppImage、DEB、RPM、tar.gz |

共 4 种平台／架构组合、13 个分发包。每个版本在对应平台编译 Rust 服务；macOS Universal 同时包含两种架构的 Electron 和 Rust 服务。导出时检查服务架构、执行权限和分发包数量，并生成 SHA256 校验文件及带提交编号的构建清单。

macOS 首次使用标准 Intel 运行机，第二次尝试使用 ARM64 运行机。两者都要验证 Electron 和 Rust 服务的双架构、签名及应用启动。默认分支当前提交的推送或手动构建若因 GitHub 未能分配运行机失败，且另外三个平台都成功，恢复流程会在原构建中重试一次 macOS 任务及其下游步骤，保留构建号与已有产物。人工取消、代码或签名错误不会触发自动重试。所有平台通过后，只有原本要求发布的手动构建才会发布。
