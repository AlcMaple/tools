# 番外小站（原 MapleTools）— 个人追番管理、多源动漫搜索与本地媒体工具

番外小站（原 MapleTools）由 [AlcMaple](https://github.com/AlcMaple) 开发，提供网页追番应用和 Windows / macOS 桌面应用。支持个人追番列表、观看进度记录、新番周历、Bangumi 番组计划资料查询，以及稀饭动漫（Xifan）、Girigiri 动漫、嗷呜动漫（Aowu）的多源搜索。桌面端还提供番剧下载、本地媒体库、账号自动同步、文件管理、游戏阵容查询和妙语收藏。

[在线追番](https://anime.alcmaple.cn/) · [下载桌面版](https://github.com/AlcMaple/tools/releases) · [功能与使用场景](docs/使用场景.md) · [English](README.en.md)

## 你可以用它做什么

| 你的需求 | 对应功能 | 使用入口 |
| --- | --- | --- |
| 查找稀饭动漫 / Xifan 的番剧并选集下载 | 稀饭源搜索、选集、下载队列、暂停与续传 | 桌面端「搜索下载」 |
| 查找 Girigiri 动漫并与其他来源一起管理 | Girigiri 源搜索与下载，为追番条目绑定多个观看来源 | 桌面端「搜索下载」「我的追番」 |
| 搜索嗷呜动漫 / Aowu | 嗷呜源搜索与下载 | 桌面端「搜索下载」 |
| 记录看到第几集，管理想看和在看的番剧 | 个人追番管理、观看集数、标签和观看链接 | 网页端、桌面端「我的追番」 |
| 查看本季新番星期几更新 | 番剧周历、新番时间表 | 网页端、桌面端 |
| 查番剧简介、Staff、评分等资料 | Bangumi / BGM 番组计划元数据查询 | 番剧详情；桌面端「动漫查询」 |
| 整理已经下载到电脑的番剧 | 本地目录扫描、缩略图和视频播放 | 桌面端「本地播放器」 |
| 在电脑和手机之间同步追番 | 登录同一账号，追番进度自动同步 | 桌面端设置及网页版追番页 |
| 在网页和桌面之间同步追番 | 网页版账号登录、追番数据上传与拉取 | 桌面端「网页版账号」及追番页 |
| 保存游戏阵容与有趣发言 | 锦囊妙计、妙语库 | 桌面端 |

稀饭动漫、Girigiri、嗷呜是第三方内容来源，番外小站是整合这些来源的独立应用。各来源的搜索、登录和播放可用性受源站影响。

### 两端与同步的区别

网页和桌面用同一账号同步追番。打开桌面上的追番、锦囊妙计或妙语库可直接登录，也可先在本机使用。旧版已配置坚果云的设备升级后，可以备份并迁入旧记录。

Bangumi 资料查询不等于同步 Bangumi 官方账号的收藏。选择工具时，可通过[使用场景与功能边界](docs/使用场景.md)核对需求。

<p align="center">
  <img src="docs/screenshots/hero.png" alt="番外小站主界面" width="860" />
</p>

## 功能一览

- **多源搜索与下载** — 同时检索 Aowu、Xifan、Girigiri 三个流媒体站点的资源，串行队列下载，支持暂停 / 续传 / 单集重试 / 切换备源。
- **追番管理** — 在 BGM 详情页或搜索卡片一键追番；「我的追番」汇总页统一管理观看状态、当前集数与绑定的观看链接；总集数缺失（长寿番 / 季番初期）也能手动填写。
- **多源绑定与跳转观看** — 一部番可同时绑定 Aowu / Xifan / Girigiri / 自定义 URL（如 B 站）多个来源，行尾一键在外部浏览器打开对应播放页继续观看。
- **本季番剧周历** — 按周一-周日展示本季更新计划，当日列自动高亮。
- **Bangumi 元数据整合** — 自动拉取 BGM 元数据、Staff、剧情简介，剧场版额外展示片长；简介为日语原文时回退到萌娘百科中文版。
- **账号同步** — 跨设备自动同步，桌面断网可继续编辑，联网后自动保存到账号
- **本地媒体库** — 扫描配置好的目录树，自动提取 ffmpeg 缩略图，按番剧组织展示。
- **文件浏览器** — 内置跨平台文件管理，支持视频 / 图片 / 文档预览，删除支持移到回收站 / 永久删除。

## 截图

| 番剧周历 | 搜索与下载 |
|---|---|
| <img src="docs/screenshots/anime-calendar.png" width="420" /> | <img src="docs/screenshots/search-download.png" width="420" /> |

| 番剧详情 | 本地媒体库 |
|---|---|
| <img src="docs/screenshots/anime-info.png" width="420" /> | <img src="docs/screenshots/local-library.png" width="420" /> |

## 平台支持

| 平台 | 架构 | 状态 |
|---|---|---|
| Windows 10/11 | x64 | ✅ 主测平台 |
| macOS 11+ | arm64（Apple Silicon） | ✅ 主测平台 |
| macOS Intel | x86_64 | ❌ 暂不发布 |
| Linux | — | ❌ 暂不发布 |

## 前置依赖

> [!Note]
> **必须在系统 PATH 中安装 ffmpeg**。本应用不内置 ffmpeg，下载视频与提取本地缩略图均依赖系统 ffmpeg。
>
> - Windows：从 [ffmpeg.org](https://ffmpeg.org/download.html) 下载，将 `bin` 目录加入 PATH
> - macOS：`brew install ffmpeg`

> [!Tip]
> macOS 首次打开提示"无法验证开发者"时，请右键 App → 选择"打开"，
> 或执行 `xattr -d com.apple.quarantine /Applications/MapleTools.app`。

## 配置与密钥

**桌面应用不需要任何环境变量或密钥文件**，克隆后可直接启动运行。所有可选凭据都在应用内「设置」页按需配置，只存本机（`userData`），不进仓库、不参与同步：

| 凭据 | 设置页入口 | 作用 | 不配置的影响 |
| --- | --- | --- | --- |
| BGM 账号（访问令牌 / 网页登录） | BGM 账号 | 令牌让 API 走登录态（限额更宽，详情 / 别名搜索可用）；网页登录把 HTML 抓取提速（匿名约 16s → 登录约 0.6s）。令牌生成：[next.bgm.tv/demo/access-token](https://next.bgm.tv/demo/access-token) | 功能可用，搜索明显变慢 |
| 坚果云 WebDAV | 旧数据迁移 | 将旧追番、锦囊妙计和妙语库备份迁入账号 | 可继续使用本机数据 |
| 稀饭账号 | 稀饭账号 | 在线观看源登录态 | 部分源不可用 |
| QQ 邮箱授权码 | 邮件提醒 | 周历刷新后自动发邮件提醒 | 不发邮件 |

**网页版（`web/`）**：部署密钥（`AUTH_SECRET`、SMTP 发信、Google 登录等）全部走**进程环境变量**，代码不读任何 `.env` 文件；做法见 [`web/README.md`](web/README.md) 的「环境变量」章节。

## 目录结构

```
.
├── src/              Electron 源码（main / preload / renderer）
├── scripts/          构建脚本（Windows 打包、主题生成等）
├── resources/        应用图标等静态资源
├── docs/             开发文档（scraping/抓取手册 · regression/回归用例 · release/发布 · design/设计 · troubleshooting/排错 · archive/归档）
├── archive/          历史原型（Python/JS 旧版，不参与构建，仅留档）
├── package.json
├── electron.vite.config.ts
└── ...
```

## 依赖与运行指南

### 安装依赖

在**仓库根目录**安装一次即可开发桌面端和网页版，建议使用 Node.js 22 LTS（22.12 或以上）：

```bash
npm install
```

如果以前在根目录和 `web/` 都装过，首次切换时在根目录用一次 `npm ci` **代替**上面的命令，让 npm 清理旧的两套安装。以后照常用 `npm install`

两端保留各自的依赖清单，共用根目录的锁文件和兼容版本的包。给网页版加包时，在根目录运行 `npm install <包名> -w web`；版本不同的依赖仍可能出现在 `web/node_modules`，不用手动删

### 本地开发运行

从根目录选择要启动的一端：

```bash
npm run dev       # 桌面版
npm run dev:test  # 桌面测试，同时启动本地同步服务
npm run dev:web   # 网页版，http://localhost:5174
```

#### 源码运行与本地联调

直接运行 `npm run dev` 可连接正式站。使用日常账号登录，或在桌面登录窗口点「注册账号」，注册完成后自动登录。源码版和安装版登录同一账号即可同步数据

要测试桌面同步，运行 `npm run dev:test`。这一条命令会启动桌面和本地同步服务，无需打开浏览器。登录时用户名和密码都填 `admin888`。用其他账号登录源码版，或在安装版登录，应用会连接正式站

要换账号，在「设置 → 云同步」退出后重新登录。正式站和开发站各自保留记录和待同步的改动

开发站默认用 `5174`，桌面渲染服务默认用 `5173`。如果开发站改用其他端口，可以通过 `MAPLETOOLS_WEB_URL` 指定

```bash
MAPLETOOLS_WEB_URL=http://localhost:5180 npm run dev
```

### 项目打包分发

生成适用于当前操作系统的安装包及可执行文件。

```bash
npm run dist
```

打包产物输出在 `dist/` 目录下（如 `.exe`, `.dmg` 等）。

## 参与开发

这个项目目前由我一个人维护。一个人写久了难免遇到瓶颈，很多功能也只是顺着我自己的使用习惯长出来的——所以很欢迎有新的想法、新的视角加进来一起做。

- **随便提** — 有想法、踩到 Bug、想要某个功能，都欢迎开 [Issue](https://github.com/AlcMaple/tools/issues)。
- **直接动手** — 想加功能 clone 下来该写写，写完发 [Pull Request](https://github.com/AlcMaple/tools/pulls) 就行。有活你就直接往里加。
- **审核归我，但门槛不高** — 是否合并最终由我把关，主要是保证整体方向和代码风格一致；只要理由站得住、不破坏现有体验，基本都会采纳。

不挑经验，新人完全 OK——很多时候反而是新人能带来我想不到的角度。
上手路径：想知道某个功能的代码在哪，看 [`docs/功能索引.md`](docs/功能索引.md)（功能 → 文件地图）。
另外 [`AGENTS.md`](AGENTS.md) 最初是写给 AI 看的——用 AI 辅助开发的话，可以让它先读一遍；不用 AI 也一样，自己翻翻就能大致了解这套代码的一些约定。这些约定只是参考，不会卡得很严，放心写就好。
