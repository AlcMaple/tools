import type { FeatureDescription } from './knowledge'
import { SHARED_ANIME_COVER_MAX_MB } from '../../shared/shared-anime'
const feature=(id:string,title:string,purpose:string,entry:string,steps:string[],limitations:string[],tools:FeatureDescription['tools']=[],audience:'public'|'authenticated'='authenticated'):FeatureDescription=>({id,revision:1,title,purpose,entry,steps,limitations,tools,mode:tools.length?'tool':'explain',audience})
export const SITE_FEATURES:readonly FeatureDescription[]=[
  {...feature('web.feedback','反馈与建议','向开发者反馈问题或建议，并查看回复。','/#/feedback',['从侧栏、设置或报错旁打开反馈，填写内容，可添加截图','在我的反馈中查看回复或继续补充'],['未登录也可提交；匿名记录只在提交时的浏览器内查看','只有管理员可处理反馈；Agent 不读取反馈、截图、邮箱，也不代用户提交或代管理员回复'],[],'public'),revision:2},
  {...feature('web.calendar','番剧周历','按星期查看番剧更新与已加载资料。','/#/',['打开番剧周历，切换横向或纵向视图','本季和往期周历都可点海报上的「下载」查看这部番的资源','管理员可点海报左上角的铅笔进入「设置在线观看」'],['Agent 只读取已有缓存，过期不自动联网刷新','「更新到第几集」由放送日期按每周一集推算，不联网核对；停播、合并或分割放送会有偏差'],['readCachedCalendar','readCurrentAnimeContext','readAiringSchedule'],'public'),revision:5},
  {...feature('web.search','找番与离线索引','在加番入口按番名查找候选。','/#/tracks',['打开加番搜索','默认搜索 Bangumi 离线索引与用户补充的番剧，Bangumi 在线搜索由用户主动选择'],['Agent 仅使用本地索引和补充表；缺索引不借远端站点搜索','离线完结状态未知，标签相似不是模型推荐结论'],['searchOfflineAnime']),revision:2},
  {...feature('web.sharedAnime','用户补充番剧资料','补充 Bangumi 未收录的番剧，让其他人从目录找到并加入追番','/#/tracks',['在手动条目的详情或回填窗口点「补充公开资料」','填写简介和中文名或作品原名，公开标签每行填写一个，也可补充别名、日期与总集数','可在「公开封面」选择一张图片，发布后在加番、全部番剧和作品简介显示','点击发布后，可在加番或全部番剧按中文名、作品原名或别名找到该条目，也可把另一条手动记录关联到它','发布者和管理员可打开作品简介修改资料、补传、更换或移除公开封面'],[`公开封面最大 ${SHARED_ANIME_COVER_MAX_MB} MB，个人封面归各自的手帐`,'发布和关联保留个人进度和标签','Agent 不代为发布或修改公开资料'],[],'public'),revision:2},
  {...feature('web.tracks','我的追番','管理自己的追番状态、进度、标签、收藏程度及鉴赏神回。','/#/tracks',['在卡片和编辑弹窗添加标签时，可选择自己用过的标签，也可继续输入新标签','登录后添加番剧或手动条目；搜索结果可连续点击加入，每部保存后单独确认，已存在的条目不改动','在卡片编辑进度、状态、标签或详情；已设置外部链接的作品按记录的集数直接观看','管理员可在卡片的「更多」里点「设置在线观看」，列表可直接点，时间线可点番名后设置','卡片点「更多」里的「下载」，列表直接点「下载」，时间线点番名后也可下载，手动条目可关联 Bangumi 或站内公开资料','可导入 Bangumi 收藏，桌面端登录同一账号后自动同步追番','让纱雾预览追番添加或状态、进度、标签的改动，核对新旧值后点击确认再执行'],['私人资料仅当前账号可读','Agent 可预览追番添加与状态、进度、标签变更：旧值和 revision 由服务端读取，用户点击确认后由独立接口执行并回读；取消即不写','Agent 不代为删除、上传封面或导入，添加只用离线已收录的正数条目、不联网补全'],['listMyTracks']),revision:10},
  {...feature('web.community','同好手帐','浏览用户主动公开的番剧、点评与推荐。','/#/community',['读完公开推荐或手帐条目后可直接观看，已登录可明确加入自己的想看；已有进度保持不变','打开同好手帐查看公开用户或公开点评','从条目进入番剧讨论或公开用户页'],['关闭公开开关或撤回发布后不再进入工具结果','公开用户按公开开关计数；追番、点评与推荐按动画记录统计，筛选和查询时点见可展开来源明细'],['listPublicReviews','aggregatePublicData'],'public'),revision:4},
  {...feature('web.catalog','全部番剧','按番名、年份与题材查找动画，可观看、追番或查找下载资源','/#/anime',['点击封面预览大图，关闭后回到原来的卡片','点击番名查看公开简介与别名，关闭后保留原筛选；可接着观看或加入想看','点海报上的「下载」或作品简介里的「下载资源」查找整季、分集和其他发布，管理员提供的资源优先展示，其后是直链及蜜柑计划发布说明里的网盘分享和提取码，磁力链接可点「复制磁力」','管理员可点「逐集设置下载」填写文件直链，核对按规律生成的缺集链接；整季直链齐全时可按集下载或复制整季直链，支持的官方下载页可通过浏览器扩展选择最高画质','下载面板可查看 AnimeGarden 当前查询的作品编号或关键词，点「修改关键词」重新搜索，也可恢复自动搜索','打开全部番剧，按评分或最新排序、按年份筛选或搜番名','搜索框旁点「定位」，输入番名实时查看当前列表的候选；在结果右侧点「定位」跳到对应卡片，保留现有筛选和排序','按题材找番中点题材或手动输入，光标在哪个框就加进哪个框，结果实时更新；清空题材可恢复目录','在海报上点圆章追番；点试看时，已设置外部链接的作品直接打开当前集，其余作品可挑片源'],['AnimeGarden 的收录和做种情况因作品而异，ANi 提供近期发布的直链，管理员可补充或更正链接','已登录用户可查看仅按关键词命中的候选，下载前核对作品与集数','封面由服务器后台补，缺少封面的卡片显示星形占位','管理员可以编辑卡片资料、封面和观看链接，可开关「只看无封面」','Bangumi 受限条目仅对管理员和获授权账号显示','当 Bangumi 公开页明确提示条目不存在时，设置在线观看的总集数会同步到卡片、作品简介和篇幅筛选','Bangumi 条目来自每周更新的离线索引，目录也会收录用户发布的番剧资料'],[],'public'),revision:17},
  feature('web.relatedAnime','相关作品','从目录条目查看前传、续集与番外等直接关联动画。','/#/anime',['在条目点击相关作品','按关系分组查看；查看关联可继续打开另一作品，返回上一部恢复前一条目','登录后可将未收藏条目加入想看'],['作品关系不代表推荐观看顺序','资料尚未准备好与没有关联分开显示；不在浏览时请求外站'],[],'public'),
  feature('web.reviews','点评与推荐助手','为已在看或看完的番剧整理点评或推荐草稿。','/#/tracks',['进入符合状态的追番卡片，点击点评','填写问题、调整草稿，明确点击发布或撤回'],['须登录并拥有该番剧；想看和观望不满足写点评条件','Agent 不直接生成发布请求；模型连接状态以当前配置为准']),
  feature('web.backup','备份与恢复','把自己的追番和点评导出一份留在本地，需要时导回。','/#/settings',['在设置的备份与恢复口袋选择导出（ZIP 可导回，Markdown 只供阅读）','从备份恢复时选择之前导出的 .zip 或 data.json，按条目合并、谁改得晚用谁'],['导入只认 ZIP / JSON；别人的备份只导入追番列表，不含点评','Agent 不代为导出或导入']),
  {...feature('web.auth','登录与注册','使用账号登录后管理私人数据。','/#/settings',['点击登录/注册，使用已开通的登录方式','在设置中按界面流程修改账号、密码与公开开关','管理员在站点管理的「封面管理」检查全站、公开条目和个人封面，按状态或编号查看原图、实际格式、记录格式及变更历史','展开条目可按需修正格式、采纳现图、上传、转存历史外链或移除，确认后自动复查，处理结果可在操作日志查询'],['访客可了解登录流程，但不执行账号操作；不向 Agent 提供密码或验证码','Agent 不读取或代为处理封面'],[],'public'),revision:2},
  feature('web.email','邮箱验证码','使用已启用的邮箱验证码入口登录或绑定邮箱。','/#/settings',['点击邮箱登录或设置中的邮箱入口','本人填写验证码完成操作'],['入口取决于服务器邮件配置；Agent 不发送邮件或读取验证码'],[],'public'),
  feature('web.google','Google 登录','通过已启用的 Google 登录入口验证账号。','/#/settings',['点击 Google 登录并完成提供方流程'],['只在服务器配置就绪时启用；Agent 不代为操作凭据'],[],'public'),
  feature('web.github','GitHub 登录与注册','通过已启用的 GitHub 入口核验主邮箱并登录，同邮箱进入已有账号。','/#/settings',['点击使用 GitHub 继续，完成授权；新邮箱首次注册'],['只在服务器配置就绪时启用；需要已验证主邮箱；Agent 不代为操作凭据'],[],'public'),
  feature('web.linuxdo','LinuxDO 登录与注册','通过已启用的 LinuxDO 入口登录，首次授权自动创建账号。','/#/settings',['点击使用 LinuxDO 继续并完成授权','再次登录进入同一个 LinuxDO 身份对应的账号'],['只在服务器配置就绪时启用；不按论坛用户名或邮箱合并已有账号；Agent 不代为操作凭据'],[],'public'),
  {...feature('web.settings','偏好与公开设置','调整站点显示、账号资料、公开范围与 AI 配置。','/#/settings',['进入设置修改已有选项','公开追番由用户主动开启','管理员在「设置 → 站点管理」切换「管理权限」或「受限番剧」，勾选或取消勾选用户后保存','在「后台任务」按最近活动查看周历、补录、BGM、封面和机内备份状态，展开封面或追番资料补全，按番名、编号或错误码查失败阶段与后续结果，复制任务摘要可带上全部保留的明细；追番资料补全支持检查当前缺项并逐条补全','在同一处打开「操作日志」，按操作类型、关键词和本地起止分钟查询管理员对公共内容、账号权限和反馈的操作'],['日志仅管理员可查，不包含个人追番活动','自己的权限和超级管理员在网页上只读','账号配置与 Agent 四项偏好是不同设置','Agent 不修改设置、读取后台任务、操作日志或 API key']),revision:7},
  {...feature('web.xifan','稀饭播放入口','从追番条目选择稀饭来源并播放。','/#/tracks',['在条目点击继续看，选择片源与集数；也可以点纱雾的播放预览进入同一张播放页','播放页明确点记到第N集后才保存手帐，浏览与回看不会自动改变进度'],['搜索、解析与播放由用户点击触发；Agent 无在线片源查询工具','回执来自播放页真实事件，退到稀饭自己的播放器后状态不可知']),revision:3},
  {...feature('web.girigiri','Girigiri 播放入口','从追番条目选择 Girigiri 来源并播放。','/#/tracks',['在条目点击继续看，选择片源与集数；也可以点纱雾的播放预览进入同一张播放页','播放页明确点记到第N集后才保存手帐，浏览与回看不会自动改变进度'],['来源搜索和播放不是 Agent 工具；Agent 不自动访问源站','未关联片源时先选片源，认好才有播放页']),revision:3},
  {...feature('web.orderJudge','接单评估','把客户材料整理成需求清单，发免登录链接让客户确认范围，一次性单报价，长期单按月固定费。','/#/judge',['在整理页粘贴文字、截图、视频、PDF、Word、压缩包或网址，点整理需求','清单里每条需求标优先级、新做或接手改、预计小时和理由，并列出不包含的内容和要问客户的问题','在项目里点追加需求，放入客户新给的材料，整理出下一版','生成客户确认链接发给客户，客户选方案、勾选、加需求后提交，再按这份生成新版本','长期合作的项目按每月投入小时定月费，第一个月交付路线图和可行性结论','客户同意月费后可在每月回顾里填写月份、实际工时和做完后觉得亏、刚好或值，保存后用于后续同类项目估价'],['须登录；AI 跟随账号设置，服务器 AI 与助手共用额度','每个项目最多 20 个版本','客户确认链接 30 天过期，客户看不到价格和小时','Agent 不读取材料或需求清单，也不代为整理']),revision:6},
  feature('web.rewards','放映福利','查看当前账号积分与已启用的权益兑换。','/#/rewards',['进入放映福利查看个人状态','本人确认后兑换权益'],['按服务器开关和账号名单开放；Agent 不兑换或抽取']),
  feature('web.invites','邀请权益','使用账号已开放的邀请功能。','/#/rewards',['在放映福利查看邀请入口'],['受邀请开关及账号资格约束；Agent 不读取或分发私人邀请码']),
  feature('web.lottery','幸运扭蛋','使用账号已开放的抽取功能。','/#/rewards',['在放映福利查看可用次数并本人点击抽取'],['受扭蛋开关及账号资格约束；Agent 不代为抽取']),
  feature('web.announcements','站内公告','查看当前公告及版本提醒。','/#/',['首页展示当前公告','可按界面选择本版本暂不再显示'],['账号与访客的公告偏好各自隔离；Agent 不修改公告状态'],[],'public'),
]
// 仅构建校验使用，不进入模型或公开快照。每个顶层 API 入口必须有功能归属。
export const SITE_API_FEATURES:Readonly<Record<string,string>>={
 '/api/catalog/performance':'infrastructure.monitoring',
 '/api/catalog/external-watch':'web.catalog',
 '/api/catalog/:id/external-watch':'web.catalog',
 '/api/catalog/:id/external-watch/:episode':'web.catalog',
 '/api/catalog/:id/related':'web.relatedAnime',
 '/api/catalog/:id/downloads':'web.catalog',
 '/api/catalog/:id/shared':'web.sharedAnime',
 '/api/request-log':'infrastructure.monitoring','/api/subject-cover/:id':'infrastructure.cover','/api/boot-log':'infrastructure.monitoring','/api/health':'infrastructure.health','/api/health/bgm':'infrastructure.health','/api/cover/*':'infrastructure.cover','/api/auth':'web.auth','/api/auth/oauth':'web.auth',
 '/api/rewards':'web.rewards','/api/community':'web.community','/api/announcements':'web.announcements',
 '/api/feedback':'web.feedback','/api/tracks':'web.tracks','/api/reviews':'web.reviews','/api/backup':'web.backup','/api/order-judge':'web.orderJudge','/api/order-judge-scope':'web.orderJudge','/api/agent':'agent.run','/api/xifan':'web.xifan','/api/girigiri':'web.girigiri','/api/player':'web.xifan','/api/search':'web.search','/api/catalog':'web.catalog','/api/catalog/genres':'web.catalog','/api/catalog/:id':'web.catalog','/api/catalog/:id/details':'web.catalog','/api/catalog/:id/cover':'web.catalog','/api/catalog/:id/cover-file':'web.catalog','/api/search-log':'web.search','/api/calendar':'web.calendar','/api/calendar/seasons':'web.calendar','/api/calendar/seasons/:key':'web.calendar',
}
export interface SiteFeatureAccess { email:boolean;google:boolean;github:boolean;linuxdo?:boolean;rewards:boolean;invites:boolean;lottery:boolean;community?:boolean;orderJudge?:boolean }
function webFeatureFlag(name:string):boolean{
 const raw=process.env[name]?.trim().toLowerCase()
 if(raw==='true'||raw==='1')return true
 if(raw==='false'||raw==='0')return false
 return process.env.NODE_ENV!=='production'
}
export const communityWebEnabled=():boolean=>webFeatureFlag('COMMUNITY_ENABLED')
export const orderJudgeWebEnabled=():boolean=>webFeatureFlag('ORDER_JUDGE_ENABLED')
export function enabledSiteFeatures(flags:SiteFeatureAccess,guest=false):string[]{
 const gates:Record<string,boolean>={'web.email':flags.email,'web.google':flags.google,'web.github':flags.github,'web.linuxdo':flags.linuxdo===true,'web.rewards':flags.rewards,'web.invites':flags.invites,'web.lottery':flags.lottery,'web.community':flags.community!==false,'web.orderJudge':flags.orderJudge!==false}
 return SITE_FEATURES.filter(f=>(!guest||f.audience==='public')&&gates[f.id]!==false).map(f=>f.id)
}
