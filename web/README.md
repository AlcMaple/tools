# 番外小站网页版（`web/`）

网页版用自己的 `package.json` 声明依赖，作为 npm workspace 和桌面端共用根目录的锁文件。相同版本共享安装，版本冲突的包由 npm 分开放置

## 技术栈

- 前端：React 18 + Vite + Tailwind 3
- 后端：Hono
- 环境：Node.js 20 或更高版本

## 本地开发

在仓库根目录执行：

```bash
npm install
npm run dev:web
```

打开 http://localhost:5174。之后也可以在 `web/` 直接运行 `npm run dev`；下面的网页专用命令均在 `web/` 执行，无需重复安装

- **零配置起步**：本地开发会自动创建管理员测试账号 `admin888`（密码 `admin888`）；不配任何密钥也能跑通注册登录、周历、追番与基础界面。需要测试 AI、OAuth 或 SMTP 时，再把 [`web/.env.example`](.env.example) 复制为 `web/.env.local` 按需填写
- **自有服务器部署**：在 `web/` 执行 `npm run build` 生成 `dist/`，再通过 `npm start` 启动；若需离线番剧搜索与全部番剧目录，首次部署需先执行 `DATA_DIR=<数据目录> npm run sync:index` 生成 `bgm_index.db`（完整步骤见 [`docs/web/唐人云部署.md`](../docs/web/唐人云部署.md)）

### 手动追番与 BGM 回填

加番窗口用「找 BGM 条目 / 自己记一条」页签分开两条路径：手动页会先建立待回填手动卡（负数 `bgmId`），标题只填写一次。卡片出现「回填 BGM」后，可用原卡标题在同一窗口选择 BGM；回填更新官方资料，保留观看进度、自定义标签与用户封面。

### 邮箱验证码注册 / 登录（可选）

邮箱入口统一发送一次性验证码：已有邮箱账号验证后直接登录，新邮箱验证后自动创建账号并登录，不设置密码。它不会自动把邮箱绑定到已有的用户名账号，旧账号继续使用原登录方式。开发环境默认把验证码打印到服务端控制台，生产环境必须配置 SMTP；没有 SMTP 时不影响原有的用户名 / 密码登录，只会停用邮箱入口

```bash
EMAIL_MODE=smtp \
SMTP_HOST=smtp.example.com \
SMTP_PORT=587 \
SMTP_SECURE=false \
SMTP_USER=mapletools@example.com \
SMTP_PASS='不要写进仓库' \
SMTP_FROM='MapleTools <mapletools@example.com>' \
npm run dev
```

验证码是短时、单次、限次数的邮箱所有权确认，不把浏览器自动填充或设备信息当作身份凭据。登录后的安全 Cookie 最长保留 30 天；退出、换设备或 Cookie 失效后需要重新验证邮箱。生产部署时这些变量应放在部署目录外的进程管理器环境文件中

### 管理员强制重置密码与密保

用户同时忘了密码和密保时，管理员在「反馈与建议 → 反馈管理」顶部输入用户名生成重置链接（「我自己」可给自己生成）。链接 30 分钟内有效、只能用一次；账号有已验证邮箱且 SMTP 已配置时会同时发到邮箱，否则复制链接转交用户。用户打开链接后同时设置新密码和新密保，成功后所有旧会话失效。邮箱验证码注册的账号没有密码，不能签发。

### 多管理员设置

通过 `FEEDBACK_ADMIN_USER_IDS`（逗号分隔的用户 ID）或 `FEEDBACK_ADMIN_EMAIL`（已验证的邮箱）指定首位管理员。管理员在「设置 → 管理员」勾选或取消勾选账号，点「保存权限」后一起生效。已登录的用户刷新页面即可看到对应入口，网页授权随账号保存在数据库中

自己和服务器配置的超级管理员在名单里只读。只有超级管理员可以给超级管理员签发重置链接。用户获得管理权限时，之前为该用户签发的待用重置链接作废；撤销其管理权限时，该用户签发的待用链接也作废

本地回归：在 `web/` 执行

```bash
npm run test:account-reset
npm run test:admin-accounts
```

测试用临时数据库直接驱动路由，覆盖权限、签发、旧链接作废、一次性、重置后旧密码和旧会话失效、新密保可用于自助找回；不发邮件、不连外部服务。手动试流程不依赖 SMTP：链接始终显示在生成它的页面上

### 代理（仅本地、按需）

Node 的 `fetch` 默认不走系统代理。未设置代理环境变量时，开发服务会先尝试直连；如果是
Clash TUN / fake-ip 黑洞，会从 macOS 系统代理、Clash/Mihomo 控制器的混合端口和常见端口
里找本地代理。若 Clash 比服务晚启动，第一次真实请求失败时还会触发一次本地端口重新对齐，
不会定时探测，也不会为重新对齐额外访问源站。

若你的 Clash 是「系统代理模式（非 TUN）」或本地没有可读的控制器端口，跑之前挂上代理环境变量
（换成你 Clash 的 HTTP 端口）：

```bash
HTTPS_PROXY=http://127.0.0.1:7890 npm run dev
```

Vercel / 生产 VPS 不走这套本地自动对齐；按部署环境显式配置代理或保持直连。

## 环境变量

生产代码只读进程环境变量，或由 `MAPLETOOLS_ENV_FILE` 明确指定的部署目录外文件；不会读取生产仓库里的 `.env`。本地开发才会读取被忽略的 `.env.local` / `.env`。`.gitignore` 不是密钥边界：生产 key 应放在 `/opt/mapletools-data/` 这类仓库外目录，并限制为运行用户可读。

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `AUTH_SECRET` | 生产必需 | 会话 JWT、验证码 HMAC、OAuth 跳转 cookie 共用的根密钥，至少 32 个随机字符（可用 `openssl rand -hex 32` 生成）；生产缺失会拒绝启动 |
| `DATA_DIR` | 生产建议 | SQLite（`web.db`）与周历缓存的目录，**必须在部署目录外**（重新部署会清空部署目录），如 `/opt/mapletools-data`；dev 默认 `web/data/` |
| `NODE_ENV` | 生产设 `production` | 切换生产 cookie 名与关掉 dev 专用兜底 |
| `PORT` / `HOST` | 可选 | 默认 `3000` / `127.0.0.1`；nginx 反代场景保持回环默认即可，别绑 `0.0.0.0` |
| `CATALOG_COVER_DAILY_LIMIT` | 可选 | 每位管理员每天可更新封面的番剧部数，默认 `0` 为不限额。填正整数启用限额，例如 `31`。同一部当天只计一次，北京时间零点重新计数。改数字后重启网页服务生效 |
| `CATALOG_COVER_BACKFILL` | 可选 | 设为 `0` 可关闭启动后的全站后台自动补封面任务；默认开启 |
| `FEEDBACK_ADMIN_USER_IDS` `FEEDBACK_ADMIN_EMAIL` | 可选 | 任选其一指定超级管理员（逗号分隔用户 ID，或已验证邮箱）；之后可在「设置 → 管理员」授权其他账号 |
| `FEEDBACK_NOTIFY_TO` | 可选 | 收到新用户反馈时发送通知邮件的收件邮箱（需同时配置 SMTP） |
| `EMAIL_MODE` | 可选 | `console`（dev 默认，验证码打印到终端）或 `smtp`（生产默认，需配 SMTP） |
| `SMTP_HOST` `SMTP_PORT` `SMTP_SECURE` `SMTP_USER` `SMTP_PASS` | 可选 | 邮箱验证码与反馈通知的 SMTP 凭证（如 Brevo 的 `smtp-relay.brevo.com:587`）。未配置时停用邮箱入口，不影响用户名 / 密码登录 |
| `SMTP_FROM` `SMTP_FROM_NAME` | 可选 | 发件地址与显示名，如 `noreply@example.com`，显示名默认 `番外小站`。`SMTP_FROM` 需先在发信服务完成自有域名的 DNS 验证（SPF / DKIM），步骤见 [docs/ideas/015](../docs/ideas/015-noreply发信与第三方登录接入指南.md) |
| `GOOGLE_CLIENT_ID` `GOOGLE_CLIENT_SECRET` | 可选 | Google 登录（[Google Cloud 凭据页](https://console.cloud.google.com/apis/credentials)），**二者齐配登录按钮才出现**。OAuth 客户端登记的重定向 URI：`https://<你的域名>/api/auth/oauth/google/callback`；本地联调另加 `http://localhost:5174/api/auth/oauth/google/callback` |
| `GITHUB_CLIENT_ID` `GITHUB_CLIENT_SECRET` | 可选 | GitHub OAuth App 登录，两项齐配才显示按钮。回调：`https://<你的域名>/api/auth/oauth/github/callback`；本地使用独立 OAuth App，回调 `http://localhost:5174/api/auth/oauth/github/callback` |
| `LINUXDO_CLIENT_ID` `LINUXDO_CLIENT_SECRET` | 可选 | LinuxDO Connect 登录，两项齐配才显示按钮。回调：`https://<你的域名>/api/auth/oauth/linuxdo/callback`；本地独立应用回调 `http://localhost:5174/api/auth/oauth/linuxdo/callback` |
| `AI_API_KEY` | 服务器 AI 时必需 | DeepSeek / OpenAI-compatible 服务端 key；只在服务端进程环境中使用，不进入浏览器、数据库或日志。生产通过 `MAPLETOOLS_ENV_FILE` 从仓库外注入 |
| `AI_BASE_URL` / `AI_MODEL` | 可选 | 服务器 AI 的兼容接口地址和模型；默认 `https://api.deepseek.com` / `deepseek-flash` |
| `AGENT_AI_ENABLED` | 可选 | 不设时有 `AI_API_KEY` 就开启；`1` 强制开启，`0`（或任何非 `1` 的值）关闭全部 Agent AI（含 BYOK） |
| `AGENT_LIMITS_JSON` | 可选 | Agent 额度上限（USD，须大于零），省略的字段用保守默认值；字段见 `server/agent/external-quota.ts` |
| `AGENT_TRUST_LOOPBACK_PROXY` | 生产可选 | 设 `1` 后访客限流才信任 nginx 的 `X-Real-IP`；仅当 node 只绑回环、且 nginx 用 `proxy_set_header X-Real-IP $remote_addr` 覆写（不是透传）时开启，否则忽略转发头 |
| `AGENT_ANSWER_OUTPUT_TOKENS` | 可选 | 单次回答输出预留，256~8192，默认 8192；访客至多 2048 |
| `AGENT_DEBUG` | 可选 | Agent 诊断日志；dev 默认开启，生产默认关闭，设 `1`/`0` 可显式覆盖 |
| `AGENT_BYOK_PROFILES` | 维护者 | BYOK 白名单 JSON 数组，默认只允许 `api.deepseek.com` 基线模型；新增项由维护者核对域名、型号、上下文窗口和 USD 单价，字段 `endpoint` `model` `contextTokens` `maxOutputTokens` `price{currency,version,inputPerMillion,cachedInputPerMillion,outputPerMillion}` |
| `AGENT_MODEL_APPROVAL` | 维护者 | 启用更强服务器模型的审批记录 JSON（`model` `baselineEvaluationId` `baselinePassed` `strongerModelVerified` `approvedBy` `approvedAt`）；对应模型须已在 `AGENT_BYOK_PROFILES` 中，不自动降档 |
| `MAPLETOOLS_ENV_FILE` | 生产建议 | 绝对路径，指向仓库外的简单 `KEY=VALUE` 文件（如 `/opt/mapletools-data/.env.ai`）；生产设置后不再读取仓库内 `.env` |
| `REWARDS_ENABLED` `INVITES_ENABLED` `LOTTERY_ENABLED` | 开发 / 测试 | 积分、邀请与扭蛋后端接口开关（dev 默认开启、生产默认关闭）；前端入口目前仅在开发环境露出（`src/router.ts`） |
| `COMMUNITY_ENABLED` `ORDER_JUDGE_ENABLED` | 开发 / 测试 | 同好手帐与网页版接单评估对 Agent 的功能可见性开关（dev 默认开启、生产默认关闭）；同好手帐、接单评估与纱雾助手的前端入口默认只在开发环境露出（`src/router.ts`，构建期也可设 `VITE_COMMUNITY_ENABLED=1` / `VITE_ORDER_JUDGE_ENABLED=1` / `VITE_AGENT_ENABLED=1` 开启） |
| `REWARD_TEST_USERS` | 测试可选 | 逗号分隔的测试用户名；配置后只有名单账号能调用奖励接口 |
| `REWARD_TIME_ZONE` | 可选 | 每日首次登录与邮件时间使用的时区，默认 `Asia/Taipei` |
| `DEV_SEARCH_ORIGIN` | 仅本地 dev | 本地没有离线索引时借哪个线上站提供离线结果；用户主动在线搜索仍走本地受控入口 |
| `SENTRY_DSN` | 可选 | 服务端异常与 API 性能监控；不配置时不初始化 SDK、不上传数据 |
| `PLAYER_SENTRY_DSN` | 可选 | 裸 HTML 播放页（`/api/player/page`）的浏览器监控 DSN；运行时注入，建议与 `VITE_SENTRY_DSN` 同一个浏览器项目 |
| `VITE_SENTRY_DSN` | 可选、构建时 | 浏览器异常、React 可恢复错误、页面 / 请求性能与 Web Vitals；必须在 `npm run build` 时提供，构建后再改 pm2 环境不会生效 |
| `SENTRY_ENVIRONMENT` / `VITE_SENTRY_ENVIRONMENT` | 可选 | 服务端 / 浏览器环境名；默认分别取 `NODE_ENV` / Vite mode |
| `SENTRY_RELEASE` / `VITE_SENTRY_RELEASE` | 生产建议 | 两端使用同一个发布标识（如 Git commit），用于把同一版本的异常与性能数据归组 |
| `SENTRY_TRACES_SAMPLE_RATE` / `VITE_SENTRY_TRACES_SAMPLE_RATE` | 可选 | 性能采样率 `0..1`，默认 `0.05`；异常不受该比例影响 |
| `SENTRY_AUTH_TOKEN` | 可选、构建时 | 浏览器 source map 上传凭证（需 `project:releases` 权限）。**极敏感，不进仓库**；只在 `npm run build` 前注入。不提供时构建不产出、也不上传 map，Sentry 里是压缩栈 |
| `SENTRY_ORG` / `SENTRY_PROJECT` | 配 `SENTRY_AUTH_TOKEN` 时必需 | Sentry 组织与浏览器项目的 slug，供 `@sentry/vite-plugin` 定位上传目标 |

本地开发嫌每次命令前缀麻烦，可把密钥 `export` 进 `~/.zshrc` / `~/.bashrc` 持久生效（新开终端 `npm run dev` 自动带上；密钥只在本机，不进仓库）：

```bash
export GOOGLE_CLIENT_ID="xxx.apps.googleusercontent.com"
export GOOGLE_CLIENT_SECRET="GOCSPX-xxx"
```

Google 登录的重定向 URI 按环境各登记一条，同一客户端可登记多条，服务端按请求来源自动选用：本地 `http://localhost:5174/api/auth/oauth/google/callback`，生产 `https://<你的域名>/api/auth/oauth/google/callback`。

### 推荐与点评助手的密钥边界

- 服务器 AI：浏览器只请求本站 `/api/reviews/*`，本站服务端读取 `AI_API_KEY` 调用模型；key 只存在服务端进程环境，`Sentry` 和普通日志不会记录 `Authorization`、请求体或 key。
- BYOK：API key 只保存在当前浏览器的 `localStorage`，浏览器直接向用户填写的 OpenAI-compatible endpoint 发请求；本站只提供番剧资料并保存问题 / 草稿，不接收或转发这个 key。第三方 endpoint 不支持浏览器跨域时，切回服务器 AI。
- 生产不要把真实 key 放进 `/opt/mapletools/web/.env`、前端构建变量、Git、数据库或截图；用外部文件并由 PM2 配置设置 `MAPLETOOLS_ENV_FILE`。

### 异常与性能监控（可选）

> 跨项目复用、「哪些能抄哪些要单独生成」的完整说明见 [`docs/web/Sentry监控接入通用指南.md`](../docs/web/Sentry监控接入通用指南.md)。本机部署步骤见 [`docs/web/唐人云部署.md`](../docs/web/唐人云部署.md)。

浏览器与服务端建议放在两个 Sentry 项目，避免同名 issue 混在一起。前端监控按需动态加载；没有 `VITE_SENTRY_DSN` 的普通构建不会把浏览器 SDK 打进首屏包。`public/white-screen-probe.js` 是独立静态脚本（CSP 不允许内联），主包渲染失败、`#root` 4 秒后仍为空时兜底上报一条 `fatal`。两端都关闭默认 PII，事件发送前还会清掉 URL 查询串、Cookie、请求体和未主动设置的用户字段，请求头里**只保留 `User-Agent`**（Sentry 服务端据此还原 browser / os / device 上下文，排障常用；Cookie / Authorization / Referer 全丢）；已验证的登录账号只关联稳定主键与清理、限长的用户名，不上传邮箱、手机号、Cookie、JWT、IP 或请求体。退出、会话失效和账号切换会清空或更新用户；匿名事件没有 user。只把 trace 头传播给本站 `/api`，不发给视频源或图床，也不启用 Session Replay。服务端只采样 API，静态资源和 `/api/health` 健康探测不生成性能 span。

```bash
RELEASE="$(git rev-parse --short HEAD)"
VITE_SENTRY_DSN='https://<browser-dsn>' \
VITE_SENTRY_ENVIRONMENT=production \
VITE_SENTRY_RELEASE="$RELEASE" \
VITE_SENTRY_TRACES_SAMPLE_RATE=0.05 \
SENTRY_AUTH_TOKEN='sntrys_...' SENTRY_ORG='<org>' SENTRY_PROJECT='<browser-project>' \
npm run build
```

`SENTRY_AUTH_TOKEN` 存在时，`@sentry/vite-plugin` 会开启 `sourcemap: 'hidden'` 构建、
把 `.map` 上传到 Sentry，再按 `vite.config.ts` 的 `filesToDeleteAfterUpload` 立即从 `dist`
删掉（`server/node.ts` 直接对外 serve 整个 `dist`，留一个 `.map` 就是源码泄露）。不带该
token 时构建行为不变、不产出 map。

服务端变量放在部署目录外的 pm2 / systemd 环境中：

```text
SENTRY_DSN=https://<server-dsn>
SENTRY_ENVIRONMENT=production
SENTRY_RELEASE=<与前端构建相同的 commit>
SENTRY_TRACES_SAMPLE_RATE=0.05
```

每个服务端响应都会带 `X-Request-ID`；Sentry 启用后，同一个 ID 也会写入对应异常和性能 span，未处理异常同时在 pm2 终端日志打印该 ID。浏览器 source map 由 `@sentry/vite-plugin` 在构建时上传（见上，需 `SENTRY_AUTH_TOKEN`）；不注入该 token 时监控照常工作，只是生产压缩栈不还原到 TypeScript。服务端目前不上传 map（未压缩、栈已可读）。

## 目录

```
web/
├─ .env.example          # 环境变量模板（本地可复制为 .env.local）
├─ index.html            # Vite 入口
├─ src/                  # 前端（React、agent/、orderJudge/、reviews/、tracks/ 等）
├─ shared/               # 前后端共享类型与纯逻辑合同
├─ server/               # 后端（Hono，本地 + VPS + Vercel 共用）
│  ├─ index.ts           # Hono 应用 = API 唯一真相源
│  ├─ node.ts            # 自有 VPS 生产服务入口（挂载静态产物 + API）
│  ├─ agent/             # 纱雾 AI 助手运行时、额度与工具合同
│  ├─ bgm/               # Bangumi 索引、周历、目录与外链维护
│  ├─ player/            # 在线播放页与媒体代理
│  ├─ order-judge.ts     # 接单评估接口与三端同步
│  └─ http.ts            # 可挂代理的 fetch + 单次瞬时重试
├─ scripts/              # 离线索引构建、各类回归测试与维护脚本
└─ api/[[...route]].ts   # Vercel serverless 适配
```

### GitHub 快捷注册 / 登录

1. 在 [GitHub Developer settings → OAuth Apps](https://github.com/settings/developers) 创建 OAuth App，Homepage URL 填网站地址，Authorization callback URL 填上表对应环境的回调地址。开发和生产使用独立 App。
2. 将 `GITHUB_CLIENT_ID` 与 `GITHUB_CLIENT_SECRET` 写入部署目录外的环境文件（`MAPLETOOLS_ENV_FILE`）或进程环境；本地可用已忽略的 `.env.local`。不要使用 `VITE_` 前缀或提交密钥。
3. 重启服务、刷新页面；`/api/auth/oauth/providers` 返回 `github: true` 后，登录 / 注册窗口出现「使用 GitHub 继续」。缺任一项时入口隐藏，start 返回 404。
4. 仅申请 `user:email`，按 GitHub **已验证的主邮箱**进入现有账号或注册新账号；隐藏邮箱也支持。没有有效主邮箱时提示用户先去验证。不使用 GitHub 用户名建号，不读仓库，不保存 access token，不建立长期 GitHub 绑定；本站换绑邮箱后仍以新邮箱作为身份。
5. 本地自动回归：`npx tsx scripts/test-github-oauth.ts` 和 `npx tsx scripts/test-github-oauth.ts --disabled`。测试使用临时数据库与上游响应夹具，不连接 GitHub、不产生真实账号。上线前需另用真实 OAuth App 验证注册、再次登录与取消授权。

协议依据：[GitHub 授权码 / PKCE](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)、[已核验邮箱接口](https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user)。

### LinuxDO 快捷注册 / 登录

1. 在 [LinuxDO Connect](https://connect.linux.do) 的「我的应用接入」申请应用，回调地址填写 `https://<你的域名>/api/auth/oauth/linuxdo/callback`。本地使用独立应用，回调填写 `http://localhost:5174/api/auth/oauth/linuxdo/callback`。
2. 将 `LINUXDO_CLIENT_ID`、`LINUXDO_CLIENT_SECRET` 写入服务端进程环境或仓库外 `MAPLETOOLS_ENV_FILE`；本地可使用 `web/.env.local`。不要提交密钥，也不要加 `VITE_` 前缀。
3. 重启服务并刷新页面。`/api/auth/oauth/providers` 返回 `linuxdo: true` 时，登录和注册窗口显示「使用 LinuxDO 继续」；缺任一凭据时隐藏入口。
4. 首次授权自动创建账号，再次授权按 LinuxDO 不可变用户 ID 登录原账号。官方接口不提供已验证邮箱，因此不会按论坛用户名或响应中的邮箱合并本站账号。可以登录后在设置中绑定邮箱；绑定、换绑或解绑邮箱不删除 LinuxDO 身份。不会保存 access token 或论坛资料。
5. 本地回归：在 `web/` 执行 `npx tsx scripts/test-linuxdo-oauth.ts` 和 `npx tsx scripts/test-linuxdo-oauth.ts --disabled`。测试使用临时数据库和模拟上游，不产生真实账号。上线前用真实应用验证首次授权、再次登录、取消授权。

协议依据：[LinuxDO 官方接入说明](https://wiki.linux.do/Community/LinuxDoConnect)。使用授权码、签名短效 state cookie 和服务端密钥交换；官方文档未说明 PKCE，未假设其支持。上游限流和服务错误不自动重试。
