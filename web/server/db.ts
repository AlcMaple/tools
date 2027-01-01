// SQLite 单文件数据层。落在 VPS 的持久磁盘上:同步 API、零网络跳、零额外成本,几十个用户绰绰有余。
//
// **DB 文件位置铁律**:必须放在部署目录之外 —— 见 data-dir.ts(重新部署会清空部署目录)。
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { dataDir } from './data-dir'
import { initializeAgentHistorySchema } from './agent/history-store'
import { initializeAgentContextSchema } from './agent/context-store'
import { initializeAgentRunSchema } from './agent/run-store'
import { initializeAgentActionSchema } from './agent/actions-store'

export const db = new Database(join(dataDir, 'web.db'))
// WAL:多个浏览器同时读列表 + 偶发写互不阻塞。
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

// 建表(幂等)。用户名 COLLATE NOCASE → 大小写不敏感唯一。
//
//   pass_hash             scrypt 的 `salt:hash`;无密码邮箱账号写不可用随机值,由 password_enabled 明确区分
//   password_enabled      1 = 可用用户名 / 密码登录;0 = 使用邮箱验证码或第三方登录
//   email / verified_at   可选的邮箱登录凭据,完成一次性验证码后才写验证时间
//   token_version         改密码 / 重置密码时 +1,JWT 里带着它,验证时对不上就拒 ——
//                         **这是「改密码能踢掉所有老会话」的唯一实现方式**(无状态 JWT 默认做不到)
//   security_question     密保问题的**预设 id**,不是自由文本
//   security_answer_hash  密保答案同样走 scrypt,**绝不存明文**:答案多是真实个人信息且会跨站复用
//                         DB 一泄露就是直接接管账号
db.exec(`
  CREATE TABLE IF NOT EXISTS calendar_requests (
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    uid INTEGER,
    ip TEXT
  );

  CREATE TABLE IF NOT EXISTS users (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    username             TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash            TEXT NOT NULL,
    password_enabled     INTEGER NOT NULL DEFAULT 1 CHECK (password_enabled IN (0, 1)),
    email                TEXT,
    email_verified_at    TEXT,
    token_version        INTEGER NOT NULL DEFAULT 0,
    security_question    TEXT,
    security_answer_hash TEXT,
    created_at           TEXT NOT NULL
  );
`)

// 公告的「这条先别再出现」按账号保存。公告 id 是版本号：换一条公告只需改 id，旧的静音记录
// 自然不会影响新公告；匿名访客则由前端用本机存储兜底，不在服务端伪造账号。
db.exec(`
  CREATE TABLE IF NOT EXISTS announcement_dismissals (
    user_id         INTEGER NOT NULL,
    announcement_id TEXT    NOT NULL,
    dismissed_at    INTEGER NOT NULL,
    PRIMARY KEY(user_id, announcement_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`)

// 追番表。字段分两类:
//   **瘦列**  网页端自己要查 / 要显示的,单独成列、能索引。
//   **extra** 还没有独立列的扩展字段，以及旧版桌面同步的原始数据。
//
//   total_episodes  **NULL = 连载中**,不是 0
//   bgm_id          正数是 BGM 条目；负数是等待回填的手动条目，回填时原地换成正数
//   air_weekday     1~7,用来分「今天更新」组
//   bgm_tags        加追番那一刻锁定,之后不再覆盖
//   aliases         与 bgm_tags 同一次请求拿回来,本地搜索按别名命中要靠它
//   updated_at      毫秒时间戳,同步冲突按「后写者胜」比它
db.exec(`
  CREATE TABLE IF NOT EXISTS tracks (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id        INTEGER NOT NULL,
    bgm_id         INTEGER NOT NULL,
    status         TEXT    NOT NULL DEFAULT 'watching',
    episode        INTEGER NOT NULL DEFAULT 0,
    total_episodes INTEGER,
    title          TEXT    NOT NULL DEFAULT '',
    title_cn       TEXT    NOT NULL DEFAULT '',
    cover          TEXT    NOT NULL DEFAULT '',
    air_weekday    INTEGER NOT NULL DEFAULT 0,
    air_date       TEXT    NOT NULL DEFAULT '',
    score          REAL    NOT NULL DEFAULT 0,
    bgm_tags       TEXT    NOT NULL DEFAULT '[]',
    user_tags      TEXT    NOT NULL DEFAULT '[]',
    aliases        TEXT    NOT NULL DEFAULT '[]',
    extra          TEXT    NOT NULL DEFAULT '{}',
    observe_count  INTEGER NOT NULL DEFAULT 0,
    updated_at     INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, bgm_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS good_episode_receipts (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bgm_id      INTEGER NOT NULL,
    batch_id    TEXT NOT NULL,
    digest      TEXT NOT NULL,
    rejected    TEXT NOT NULL,
    saved_at    INTEGER NOT NULL,
    PRIMARY KEY (user_id, bgm_id, batch_id)
  );
  CREATE INDEX IF NOT EXISTS good_episode_receipts_saved ON good_episode_receipts(saved_at);
`)

// BGM 在线搜索候选的共享补充表。只有用户**确实新增追番**时才写，单纯搜索不落库；
// 全局、不按用户分，也不随用户删追番而删。离线 bgm_index.db 每周整体替换，这张表放在
// 持久 web.db 里，既不会被同步覆盖，也能让之后的用户直接复用已确认过的新条目。
db.exec(`
  CREATE TABLE IF NOT EXISTS bgm_search_additions (
    bgm_id  INTEGER PRIMARY KEY,
    name    TEXT    NOT NULL DEFAULT '',
    name_cn TEXT    NOT NULL DEFAULT '',
    aliases TEXT    NOT NULL DEFAULT '[]',
    date    TEXT    NOT NULL DEFAULT '',
    score   REAL    NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL
  );
`)

// 历史共享片源继续作为默认值，个人选择写入 account_playback_bindings。
db.exec(`
  CREATE TABLE IF NOT EXISTS xifan_binding (
    bgm_id     INTEGER PRIMARY KEY,
    xifan_id   INTEGER NOT NULL,
    xifan_name TEXT    NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0
  );
`)

db.exec(`
  CREATE TABLE IF NOT EXISTS girigiri_binding (
    bgm_id       INTEGER PRIMARY KEY,
    girigiri_id  TEXT    NOT NULL,
    girigiri_name TEXT   NOT NULL DEFAULT '',
    updated_at   INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS account_playback_bindings (
    user_id      INTEGER NOT NULL,
    bgm_id       INTEGER NOT NULL,
    source       TEXT    NOT NULL CHECK (source IN ('xifan', 'girigiri')),
    source_id    TEXT,
    source_name  TEXT    NOT NULL DEFAULT '',
    ep_offset    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id, bgm_id, source),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`)

// 稀饭登录会话 —— 每个 MapleTools 用户独立一份。只保存加密后的 cookie 罐，
// 用户名、密码、验证码都不落库；AUTH_SECRET 同时作为加密密钥的根材料。
db.exec(`
  CREATE TABLE IF NOT EXISTS xifan_session (
    user_id       INTEGER PRIMARY KEY,
    cookie_cipher TEXT    NOT NULL,
    updated_at    INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`)

// 推荐与点评助手 —— 网页端自有数据，桌面端一个字都不碰：
//   **不进 tracks.extra**（那列是给桌面富字段过路的），**不参与 tracks_rev**（桌面同步不该被它顶 409）。
// 每 (user_id, bgm_id, mode) 至多：一行草稿 + 一行「当前内容」。mode 只有 review / recommend 两种。
//
//   review_drafts   写作过程的全部临时态；发布或删除后整行清掉（问题、答案不跨发布保留）
//   review_contents 「当前内容」——published=1 已公开投影门槛之一，撤回置 0、正文保留
db.exec(`
  CREATE TABLE IF NOT EXISTS review_drafts (
    user_id    INTEGER NOT NULL,
    bgm_id     INTEGER NOT NULL,
    mode       TEXT    NOT NULL CHECK (mode IN ('review', 'recommend')),
    episode    INTEGER NOT NULL DEFAULT 0,
    spoiler    TEXT    NOT NULL DEFAULT 'none' CHECK (spoiler IN ('none', 'aired', 'all')),
    tone       TEXT    NOT NULL DEFAULT '',
    length     TEXT    NOT NULL DEFAULT '',
    questions  TEXT    NOT NULL DEFAULT '[]',
    answers    TEXT    NOT NULL DEFAULT '{}',
    body       TEXT    NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, bgm_id, mode),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS review_contents (
    user_id      INTEGER NOT NULL,
    bgm_id       INTEGER NOT NULL,
    mode         TEXT    NOT NULL CHECK (mode IN ('review', 'recommend')),
    body         TEXT    NOT NULL DEFAULT '',
    episode      INTEGER NOT NULL DEFAULT 0,
    spoiler      TEXT    NOT NULL DEFAULT 'none' CHECK (spoiler IN ('none', 'aired', 'all')),
    tone         TEXT    NOT NULL DEFAULT '',
    length       TEXT    NOT NULL DEFAULT '',
    score_shown  REAL    NOT NULL DEFAULT 0,
    tags_shown   TEXT    NOT NULL DEFAULT '[]',
    published    INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
    published_at INTEGER,
    created_at   INTEGER NOT NULL DEFAULT 0,
    updated_at   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, bgm_id, mode),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS review_contents_public_idx
  ON review_contents (user_id, mode, published);
`)

// 老库补列 —— 缺哪列补哪列,不写版本号、不写迁移文件。
function ensureColumn(table: string, column: string, decl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${decl}`)
}
// 观望次数（status='considering' 时才有意义）。提升为正式列而不是继续躺在 extra 里：
// 网页端现在也要读写它，两处各存一份必然对不上（见 AGENTS「一份数据拆成两半」）。
// 新旧稀饭编号并不对应；保留旧绑定但不拿它猜新站资源，待用户重新确认。
ensureColumn('xifan_binding', 'source_version', "source_version TEXT NOT NULL DEFAULT 'legacy'")
// 一个源站条目可能把几部番连在一起（Girigiri 的乱马1/2 = 本篇 18 集 + 热斗篇 143 集），
// 绑定时记下这部番从合集第几集之后开始，追番卡片上的集数才能直接换算成源站集数
ensureColumn('xifan_binding', 'ep_offset', 'ep_offset INTEGER NOT NULL DEFAULT 0')
ensureColumn('girigiri_binding', 'ep_offset', 'ep_offset INTEGER NOT NULL DEFAULT 0')
ensureColumn('tracks', 'observe_count', 'observe_count INTEGER NOT NULL DEFAULT 0')
// 加入追番的时间 —— 追番「年份 / 季度」时间线按它归档。updated_at 每次编辑都会刷新，
// 不能拿来归档。老记录没有真实加入时间，只能拿当时的 updated_at 兜底（偏晚），用户可在页面里改。
ensureColumn('tracks', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0')
db.exec('UPDATE tracks SET created_at = updated_at WHERE created_at = 0')
ensureColumn('users', 'token_version', 'token_version INTEGER NOT NULL DEFAULT 0')
ensureColumn('users', 'security_question', 'security_question TEXT')
ensureColumn('users', 'security_answer_hash', 'security_answer_hash TEXT')
ensureColumn('users', 'email', 'email TEXT')
ensureColumn('users', 'email_verified_at', 'email_verified_at TEXT')
ensureColumn('users', 'admin_granted', 'admin_granted INTEGER NOT NULL DEFAULT 0 CHECK (admin_granted IN (0, 1))')
ensureColumn('users', 'restricted_catalog_granted', 'restricted_catalog_granted INTEGER NOT NULL DEFAULT 0 CHECK (restricted_catalog_granted IN (0, 1))')
ensureColumn('users', 'bgm_uid', "bgm_uid TEXT NOT NULL DEFAULT ''")
// 默认关闭是隐私边界；公开大厅只筛选用户明确打开的账号。
ensureColumn('users', 'catalog_cover_source', "catalog_cover_source TEXT NOT NULL DEFAULT 'link' CHECK (catalog_cover_source IN ('link', 'file'))")
ensureColumn('users', 'tracks_public', 'tracks_public INTEGER NOT NULL DEFAULT 0 CHECK (tracks_public IN (0, 1))')
// AI 来源偏好 —— JSON `{provider:'server'|'byok', endpoint, model}`。**API key 绝不写这里**：
// 只留在本机浏览器（见 web/src/reviews/byok.ts）。endpoint / model 随账号设置跨设备同步。
ensureColumn('users', 'ai_config', "ai_config TEXT NOT NULL DEFAULT ''")
// 老账号都有真实密码,迁移时统一保持可用;只有新建的邮箱验证码账号显式写 0。
ensureColumn(
  'users',
  'password_enabled',
  'password_enabled INTEGER NOT NULL DEFAULT 1 CHECK (password_enabled IN (0, 1))',
)

// 邮箱是可选凭据:老用户没有,NULL 不参与唯一索引;新用户完成验证码后才写入。
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique
  ON users (email)
  WHERE email IS NOT NULL;
`)

// 邮箱快捷注册 / 登录的短期挑战。验证码只存 HMAC，不存明文；验证成功后在同一事务内
// 消费 challenge 并查找 / 创建账号，不能拿同一挑战重复建号或登录。
db.exec(`
  CREATE TABLE IF NOT EXISTS email_challenge (
    id           TEXT PRIMARY KEY,
    email        TEXT NOT NULL,
    code_hash    TEXT NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    verified_at  INTEGER,
    consumed_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS email_challenge_email_idx
  ON email_challenge (email, created_at DESC);
  CREATE INDEX IF NOT EXISTS email_challenge_expiry_idx
  ON email_challenge (expires_at);
`)

// 管理员签发的一次性重置链接：库里只存 sha256，泄露数据库也拿不到可用链接；
// 用后即焚，同一账号再签发时旧链接作废。
db.exec(`
  CREATE TABLE IF NOT EXISTS password_reset (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`)

ensureColumn('password_reset', 'issued_by', 'issued_by INTEGER REFERENCES users(id) ON DELETE CASCADE')

// LinuxDO 不提供已验证邮箱，以 provider + 不可变 subject 识别账号。
// 历史 Google 身份仍留在此表，但 Google / GitHub 登录只按已验证邮箱匹配。
db.exec(`
  CREATE TABLE IF NOT EXISTS oauth_identity (
    provider    TEXT NOT NULL,
    subject     TEXT NOT NULL,
    user_id     INTEGER NOT NULL,
    email       TEXT,
    created_at  TEXT NOT NULL,
    PRIMARY KEY (provider, subject),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS oauth_identity_user_idx ON oauth_identity (user_id);
`)

// 抽奖营销与公共慢源准入。积分只通过不可变账本增减；放映券 / 时效优先资格单独记权益，
// 候补位置属于容量池而不是某部番，因此切集、换番时无需重排。
db.exec(`
  CREATE TABLE IF NOT EXISTS reward_ledger (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    event_key  TEXT    NOT NULL UNIQUE,
    kind       TEXT    NOT NULL,
    delta      INTEGER NOT NULL,
    detail     TEXT    NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS reward_ledger_user_idx
  ON reward_ledger (user_id, id DESC);

  CREATE TABLE IF NOT EXISTS reward_entitlements (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    kind        TEXT    NOT NULL CHECK (kind IN ('ticket', 'priority')),
    status      TEXT    NOT NULL CHECK (status IN ('available', 'locked', 'used', 'active')),
    source      TEXT    NOT NULL,
    source_ref  TEXT    NOT NULL DEFAULT '',
    starts_at   INTEGER,
    ends_at     INTEGER,
    lock_ref    TEXT,
    created_at  INTEGER NOT NULL,
    used_at     INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS reward_entitlements_user_idx
  ON reward_entitlements (user_id, kind, status, ends_at);
  CREATE UNIQUE INDEX IF NOT EXISTS reward_entitlements_lock_unique
  ON reward_entitlements (lock_ref)
  WHERE lock_ref IS NOT NULL;

  CREATE TABLE IF NOT EXISTS invite_codes (
    user_id    INTEGER PRIMARY KEY,
    code       TEXT    NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS invite_relations (
    invitee_id INTEGER PRIMARY KEY,
    inviter_id INTEGER NOT NULL,
    code       TEXT    NOT NULL,
    rewarded   INTEGER NOT NULL DEFAULT 0 CHECK (rewarded IN (0, 1)),
    created_at INTEGER NOT NULL,
    FOREIGN KEY(invitee_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(inviter_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS invite_relations_inviter_idx
  ON invite_relations (inviter_id, created_at);

  CREATE TABLE IF NOT EXISTS reward_redemptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    request_id  TEXT    NOT NULL,
    item        TEXT    NOT NULL,
    result_json TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    UNIQUE(user_id, request_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS draw_results (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    request_id  TEXT    NOT NULL,
    prize       TEXT    NOT NULL,
    result_json TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    UNIQUE(user_id, request_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

`)

// 追番数据版本号 —— app 的「覆盖上传」靠它判断「服务器上有没有我没见过的改动」。
// **每次写入都 +1**（网页改一条、app 整包推一次，都算）。app 记住上次同步拿到的 rev，上传时带回来：
// 对得上就直接覆盖，对不上就 409 让用户选「先拉取」还是「强制覆盖」。
//
// 为什么不用时间戳比：那要信两端的本地时钟，设备时间不准就会判错方向、静默覆盖掉新数据。
// 递增号只由服务器一家发，跟时钟无关。
ensureColumn('users', 'tracks_rev', 'tracks_rev INTEGER NOT NULL DEFAULT 0')
ensureColumn('users', 'tracks_view_rev', 'tracks_view_rev INTEGER NOT NULL DEFAULT 0')
ensureColumn('users', 'playback_rev', 'playback_rev INTEGER NOT NULL DEFAULT 0')

// 本地上传封面由 /api/tracks/<bgmId>/cover-file 哨兵路径、MIME 和 coversDir 中的文件共同表示
ensureColumn('tracks', 'cover_mime', "cover_mime TEXT NOT NULL DEFAULT ''")
ensureColumn('tracks', 'cover_revision', "cover_revision TEXT NOT NULL DEFAULT ''")
// 备份恢复、同步和上传都会写封面字段；版本跟随事务变化，普通进度更新不必重新下载图片
db.exec(`
  CREATE TRIGGER IF NOT EXISTS tracks_local_cover_revision_update
  AFTER UPDATE OF cover, cover_mime ON tracks
  WHEN NEW.cover_mime != '' AND NEW.cover = '/api/tracks/' || NEW.bgm_id || '/cover-file'
  BEGIN
    UPDATE tracks SET cover_revision = lower(hex(randomblob(16))) WHERE id = NEW.id;
  END;
`)

// `v0.16.0` 把观望折成 status='plan'，真状态 / 次数放在 extra；正式列上线时旧行只拿到
// DEFAULT 0，不能靠每次启动反复猜（用户后来真改成 0 会被旧 extra 覆盖）。用一次性 marker
// 晋升历史数据，并按受影响用户各 bump 一次 rev，让桌面端看到服务器确实发生过迁移。
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`)
const LEGACY_CONSIDERING_MIGRATION = 'tracks-legacy-considering-v1'
const migrationDone = db.prepare('SELECT 1 FROM schema_meta WHERE key = ?').get(LEGACY_CONSIDERING_MIGRATION)
if (!migrationDone) {
  const rows = db.prepare(`
    SELECT user_id, bgm_id, status, observe_count, extra
    FROM tracks
    WHERE status = 'plan' OR observe_count = 0
  `).all() as { user_id: number; bgm_id: number; status: string; observe_count: number; extra: string }[]
  const updateLegacy = db.prepare(`
    UPDATE tracks SET status = ?, observe_count = ? WHERE user_id = ? AND bgm_id = ?
  `)
  const markMigration = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
  const migrate = db.transaction(() => {
    const affectedUsers = new Set<number>()
    for (const row of rows) {
      let extra: Record<string, unknown>
      try {
        const parsed = JSON.parse(row.extra || '{}') as unknown
        extra = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : {}
      } catch {
        continue
      }
      const status = row.status === 'plan' && extra.appStatus === 'considering'
        ? 'considering'
        : row.status
      const legacyObserve = Number(extra.observeCount)
      const observe = row.observe_count === 0 && Number.isInteger(legacyObserve) && legacyObserve > 0
        ? legacyObserve
        : row.observe_count
      if (status === row.status && observe === row.observe_count) continue
      updateLegacy.run(status, observe, row.user_id, row.bgm_id)
      affectedUsers.add(row.user_id)
    }
    for (const uid of affectedUsers) {
      db.prepare('UPDATE users SET tracks_rev = tracks_rev + 1 WHERE id = ?').run(uid)
    }
    markMigration.run(LEGACY_CONSIDERING_MIGRATION, new Date().toISOString())
  })
  migrate.immediate()
}

// Agent 历史独立于追番/点评同步；只新增自己的表，不递增 tracks_rev。
initializeAgentHistorySchema(db)
initializeAgentContextSchema(db)
initializeAgentRunSchema(db)
initializeAgentActionSchema(db)
