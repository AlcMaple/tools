# 如何发布番外小站桌面版

## 发布流程概览

推送本次版本的 tag 后，[正式工作流](../../.github/workflows/release.yml) 会在 GitHub Actions 构建 Windows x64 和 macOS Apple Silicon 安装包，汇总成发布草稿。核对草稿后，手动将它发布为 **Latest**

Windows 使用 `windows-latest`，macOS 使用 `macos-15`。这里的系统版本指 GitHub 提供的打包环境

---

## 什么时候该发布

| 情况 | 建议版本号 | 徽章 |
|---|---|---|
| 修了几个 bug，体验有改善 | 递增 PATCH，如 `v0.1.1` | Latest |
| 新增了功能 | 递增 MINOR，如 `v0.2.0` | Latest |
| 紧急修复刚发布版本的严重 bug | 递增 PATCH | Latest |

正式版统一设为 **Latest**。Windows 支持应用内更新，macOS 请下载 DMG 手动安装

---

## 发布步骤

### 1. 准备版本文件

核对这四个文件的版本号一致

- `package.json`
- `package-lock.json`
- `update-manifest.json`，可用 `npm run sync:manifest` 同步版本号
- `docs/release-notes/vX.Y.Z.md`，沿用 [v0.18.0 的发布说明](../release-notes/v0.18.0.md) 格式，按「新增 / 优化 / 修复」写本版变更，并保留升级相关的提示

如果桌面功能依赖新版网页版接口，例如片源双向同步，先部署并验证网页版服务，再发布桌面版

### 2. 推送本次版本的 tag

发版提交推送到 `origin/main` 后，在仓库根目录核对工作区、提交和标签。将 `vX.Y.Z` 换成本次要发布的版本

```powershell
$tag = 'vX.Y.Z'
git status --short --branch
git rev-parse HEAD
git ls-remote origin refs/heads/main "refs/tags/$tag"
```

确认工作区干净、本地 `HEAD` 与远端 `main` 的 SHA 一致、远端尚无该版本的 tag，然后执行

```powershell
git tag $tag
git push origin "refs/tags/$tag"
```

### 3. 核对构建和发布草稿

在 GitHub 的 **Actions → Release** 打开该 tag 的运行记录。流程先构建离线索引，再并行打包 Windows 和 macOS，最后由 `release` 任务创建草稿并执行 **Verify release assets**

到 [Releases](https://github.com/AlcMaple/tools/releases) 核对草稿里的 8 个产物

| 平台 | 安装包 | 配套文件 |
|---|---|---|
| Windows x64 | `.exe` | `.exe.blockmap`、`latest.yml` |
| macOS Apple Silicon | `.dmg`、`.zip` | `.dmg.blockmap`、`.zip.blockmap`、`latest-mac.yml` |

核对安装包里的版本、资产大小和两份清单的 `version`、`files` 引用。手动合并产物时，另外用清单里的 SHA-512 对照安装包，并确认两端都来自同一个 tag 对应的提交

### 4. 发布并验证更新入口

在草稿中把标题设为 `X.Y.Z (YYYY-MM-DD)`，正文使用对应 `vX.Y.Z.md`，勾选 **Set as the latest release** 后点击 **Publish release**

确认 [Latest 页面](https://github.com/AlcMaple/tools/releases/latest) 显示本版，且 [Windows 更新清单](https://github.com/AlcMaple/tools/releases/latest/download/latest.yml) 和 [macOS 更新清单](https://github.com/AlcMaple/tools/releases/latest/download/latest-mac.yml) 的 `version` 同步切到新版本

---

## 打错 tag 怎么办

只修正尚未公开发布且确认指向错误提交的 tag。先在 Actions 取消该 tag 触发的运行，确认正确的提交后再重建该标签。已公开的版本用新版本号发布修复

```powershell
git tag -d $tag
git push origin ":refs/tags/$tag"
git tag $tag
git push origin "refs/tags/$tag"
```

---

## v0.18.0 的 macOS 补构建

GitHub 在 2026 年 11 月 2 日停用了 `macos-14`。v0.18.0 的原任务完成了 Windows 构建，macOS 任务被取消，依赖两端构建的 `release` 任务因此跳过。重跑原任务仍会读取原标签里的工作流配置。 [GitHub 停用公告](https://github.blog/changelog/2026-10-01-github-actions-macos-14-runner-image-retirement/) · [原构建记录](https://github.com/AlcMaple/tools/actions/runs/47053361987)

这次用 `macos-15` 补构建了同一个 `v0.18.0` 提交，在 GitHub Actions 中复用已成功的 Windows 产物，校验后创建草稿并设为 Latest。正式工作流现已切换到 `macos-15`，新标签按上面的常规流程发布。 [macOS 补构建](https://github.com/AlcMaple/tools/actions/runs/47054386623) · [草稿汇总](https://github.com/AlcMaple/tools/actions/runs/47058744338) · [v0.18.0 发布页](https://github.com/AlcMaple/tools/releases/tag/v0.18.0)

## 「Create draft release」返回 404

两端构建成功后，先查看 `Verify release assets` 和 GitHub 草稿。草稿里 8 个产物齐全且校验通过，就按第 4 步发布。产物缺失时，先按日志排查，再重跑失败的 `release` 任务，复用保留 7 天的构建产物

v0.16.3 曾在上传同名 `builder-debug.yml` 后报 404，实际核对时 8 个必需资产都已上传。现在工作流从 YAML 文件中只收集 `latest.yml` 和 `latest-mac.yml`，其他 404 应按当次上传日志判断

---

## 注意事项

- CI 在各自的临时环境里清空 `.npmrc` 镜像配置，再安装桌面依赖
- 两个平台均由 GitHub Actions 云端构建和上传，补齐缺失产物时也可在 Actions 内汇总
