import { createMockContext, createMockSession, runButton, runCommand, type MockSession, type MockSessionOptions } from '@qqbot/sdk/testing'
import { deliverReply, normalizePlugin, type Button, type KeyboardContent, type OutgoingMessage, type PluginContext, type Scene } from '@qqbot/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin from '../src/index.js'
import { type Config, defaultConfig } from '../src/config.js'
import type { Bank } from '../src/model.js'
import { type FundPrize, addFund, fundAmount, initSchema, loadPlayers, loadSeason, manualReset, removeMember } from '../src/store.js'
import { createSqliteDB, type TestDB } from './sqlite.js'

const G = 'GROUP1'
const HOUR = 3600000
const DAY = 24 * HOUR
/** 2026-09-23 周三 12:00 北京时间 */
const WED = Date.UTC(2026, 8, 23, 4, 0, 0)
/** 2026-09-28 周一 00:00:01 北京时间：换到下一周 */
const MONDAY = Date.UTC(2026, 8, 27, 16, 0, 1)

let db: TestDB
let config: Config
let services: Record<string, unknown>

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(WED)
  db = createSqliteDB()
  await initSchema(db)
  config = { ...defaultConfig }
  services = {}
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface Who {
  id: string
  name?: string
  role?: 'owner' | 'admin' | 'member'
  /** 被 @ 的人，按顺序 */
  at?: Array<{ id: string; name?: string }>
}

/** 一条群消息的 session（和框架推来的形状一样）；`cmd` 和直接调命令处理器的地方共用 */
function sessionOf(command: string, args: string, who: Who): MockSessionOptions {
  const at = who.at ?? []
  return {
    targetId: G,
    userId: who.id,
    userName: who.name ?? who.id,
    ...(who.role ? { memberRole: who.role } : {}),
    mentions: at.map((m) => ({ id: m.id, username: m.name ?? m.id, bot: false })),
    // 机器人自己的 <@…> 不在 mentions 里，不能被当成目标
    raw: { content: `<@BOT> /${command} ${args} ${at.map((m) => `<@${m.id}>`).join(' ')}` },
  }
}

async function cmd(command: string, args = '', who: Who = { id: 'alice', name: '爱丽丝' }): Promise<MockSession> {
  return runCommand(plugin, command, args, { session: sessionOf(command, args, who), ctx: { db, config, services } })
}

/**
 * 不走 runCommand，自己造 ctx、像框架一样直接调命令处理器：runCommand 的 logger 是静默的、拿不到，
 * 要断言「打了 warn」只能这样
 */
async function cmdWithLogger(command: string, args = '', who: Who = { id: 'alice', name: '爱丽丝' }) {
  const session = createMockSession(sessionOf(command, args, who))
  const ctx = createMockContext(plugin, { db, config, services })
  const warn = vi.fn()
  // 类型上 logger 是只读的，运行时就是个普通对象
  Object.assign(ctx, { logger: { ...ctx.logger, warn } })
  await invoke(command, args, session, ctx)
  return { session, warn }
}

/**
 * 机器人发不出带按键的消息（没有 markdown 权限）。替身的 reply 默认总是发得出去，也没有开关，
 * 只能换成：带键盘的那一次失败，其余照常
 */
async function cmdNoKeyboard(command: string, args = '', who: Who = { id: 'alice', name: '爱丽丝' }) {
  const session = createMockSession(sessionOf(command, args, who))
  const reply = session.reply.bind(session)
  vi.spyOn(session, 'reply').mockImplementation((message) =>
    typeof message !== 'string' && message.keyboard
      ? Promise.resolve({ ok: false, status: 0, error: '没有 markdown 权限', raw: null })
      : reply(message),
  )
  await invoke(command, args, session, createMockContext(plugin, { db, config, services }))
  return session
}

/** 像框架一样直接调命令处理器，并把它返回的回复投递出去 */
async function invoke(command: string, args: string, session: MockSession, ctx: PluginContext<Config>) {
  const rule = normalizePlugin(plugin).commands.find((c) => c.name === command)!
  const trimmed = args.trim()
  const out = await rule.handler({ session, ctx, command, args: trimmed ? trimmed.split(/\s+/) : [], argText: trimmed })
  await deliverReply(session, out)
}

function text(s: MockSession): string {
  return s.replies.map((r: OutgoingMessage) => (typeof r === 'string' ? r : (r.text ?? r.markdown?.content ?? JSON.stringify(r)))).join('\n---\n')
}

/** 跑一条命令，顺便数它写了几行（give 这种测试直接写库的不算） */
async function run(command: string, args = '', who?: Who): Promise<[MockSession, number]> {
  const before = db.rowsWritten
  const s = await cmd(command, args, who)
  return [s, db.rowsWritten - before]
}

async function player(id: string) {
  const { state } = await loadSeason(db, G, Date.now(), config)
  return (await loadPlayers(db, G, [id], state.season, config)).get(id)!
}

/** 库里那一行的原文（没有这一行为 undefined） */
function raw(id: string) {
  return db.sqlite
    .prepare('SELECT season, ver, nickname, currency, value, master, data FROM p_slavemarket_players WHERE group_id = ? AND user_id = ?')
    .get(G, id) as { season: number; ver: number; nickname: string; currency: number; value: number; master: string; data: string } | undefined
}

/**
 * 直接改库给某人发钱（当前这一期），省得在测试里一遍遍打工。`patch` 里给了的字段（身价、主人、data）
 * 覆盖成给的值；没给的在同一期里保持原样，换期后回到初始值。data 不给就是空的：没有 data.bank 的行是合法的，
 * 银行在第一次写回时才建
 */
async function give(id: string, currency: number, name = id, patch: { value?: number; master?: string; data?: Record<string, unknown> } = {}) {
  const now = Date.now()
  const { state } = await loadSeason(db, G, now, config)
  if (!state.exists) {
    db.sqlite.prepare('INSERT INTO p_slavemarket_groups (group_id, season, week, started_at) VALUES (?, ?, ?, ?)').run(G, state.season, state.week, now)
  }
  const col = (c: 'value' | 'master' | 'data', reset: string) =>
    c in patch ? `excluded.${c}` : `CASE WHEN season = excluded.season THEN ${c} ELSE ${reset} END`
  db.sqlite
    .prepare(
      `INSERT INTO p_slavemarket_players (group_id, user_id, season, active_week, ver, nickname, currency, value, master, data)
       VALUES (?, ?, ?, 0, 1, ?, ?, ?, ?, ?)
       ON CONFLICT (group_id, user_id) DO UPDATE SET currency = excluded.currency, ver = ver + 1, season = excluded.season,
         value = ${col('value', '100')}, master = ${col('master', "''")}, data = ${col('data', "'{}'")}`,
    )
    .run(G, id, state.season, name, currency, patch.value ?? 100, patch.master ?? '', JSON.stringify(patch.data ?? {}))
}

/**
 * 给某人一笔钱，银行从 `at` 起按这笔钱计息：等价于「at 那一刻余额变动过、写回时留下了计息快照」，
 * 利息用例就不用每个都先跑一遍真实的写回
 */
async function held(id: string, currency: number, at = Date.now(), bank: Partial<Bank> = {}, name = id) {
  const full: Bank = { level: 1, limit: 1000, upgradePrice: 100, interestAt: at, interestBase: 0, accrued: 0, ...bank }
  full.interestBase = Math.min(currency, full.limit)
  await give(id, currency, name, { data: { bank: full } })
}

/** 群奖池现在有多少钱。表里只记金额，没有行就是 0 */
const fund = () => fundAmount(db, G)

/** 群行里随榜存的那份上一期奖金名单：/领取利息、/银行信息 读的就是它 */
async function lastPrize(): Promise<FundPrize | null> {
  const { state } = await loadSeason(db, G, Date.now(), config)
  return state.board?.prize ?? null
}

/** 市场文字版里的条目（去掉标题、顶上的提示行和最后一行），按编号排 */
async function marketEntries(who?: Who): Promise<string[]> {
  const lines = text(await cmd('奴隶市场', '', who)).split('\n')
  return lines.filter((line) => /^\d+\. /.test(line))
}

/** 这条命令读了几次全群贫困榜（loadPoor 那条 SQL）；不计点读玩家和直属人数。 */
async function poorScans(command: string, who?: Who): Promise<number> {
  const realAll = db.all.bind(db)
  let scans = 0
  db.all = async (sql, ...params) => {
    // 只在不读本期榜的命令里用：它和 loadPoor 共用这条查询。
    if (sql.endsWith('FROM {players} WHERE group_id = ? AND season = ?;')) scans++
    return realAll(sql, ...params)
  }
  try {
    await cmd(command, '', who)
  } finally {
    db.all = realAll
  }
  return scans
}

/** 固定种子的伪随机数（mulberry32）：采样的结果可以复现 */
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 手动重置确认按钮里的数据（在发起确认的那条回复里） */
function confirmData(s: MockSession): string {
  const msg = s.replies[0] as { keyboard: { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } } }
  return msg.keyboard.content.rows[0]!.buttons[0]!.action.data
}

/** 回复里那条带键盘的消息：键盘上方的文字 + 按行列排好的按键 */
function keyboardReply(s: MockSession): { content: string; buttons: Button[][] } {
  const msg = s.replies.find((r) => typeof r !== 'string' && r.keyboard) as { markdown: { content: string }; keyboard: { content: KeyboardContent } }
  expect(msg, '没有带键盘的回复').toBeDefined()
  return { content: msg.markdown.content, buttons: msg.keyboard.content.rows.map((r) => r.buttons) }
}

/** 让 randInt(0, 36) 开出 `n`：它取 floor(random × 37)，给 (n + 0.5) ÷ 37 最稳 */
const land = (n: number) => vi.spyOn(Math, 'random').mockReturnValue((n + 0.5) / 37)

/** 点一下轮盘的按键，顺便数写了几行 */
async function press(
  data: string,
  { id: userId, targetId = G, scene, buttonId = 'roulette' }: { id: string; scene?: Scene; targetId?: string; buttonId?: string } = { id: 'alice' },
) {
  const before = db.rowsWritten
  const r = await runButton(plugin, buttonId, data, {
    session: { targetId, userId, scene },
    ctx: { db, config, services },
  })
  return { ...r, rows: db.rowsWritten - before }
}

describe('基本流程', () => {
  it('私聊里不能玩', async () => {
    const s = await runCommand(plugin, '打工', '', { session: { scene: 'c2c' }, ctx: { db, config } })
    expect(text(s)).toBe('该游戏只能在群内使用')
  })

  it('没奴隶时自己打工：收入 16、身价 +1；冷却内再打工提示剩余时间，且不写库', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const [s, rows] = await run('打工')
    // randInt(10, 100) + randInt(floor(100/15), floor(100/8)) = 10 + 6；身价 + max(1, floor(100 × 1%))
    expect(text(s)).toContain('你没有群友只能自己去打工')
    expect(text(s)).toContain('获得收入16金币')
    expect(text(s)).toContain('你的身价提升1，现在为101金币')
    expect(await player('alice')).toMatchObject({ currency: 16, value: 101 })
    expect(rows).toBe(2) // 这一群第一次写入：群那一行 + alice

    const [again, more] = await run('打工')
    expect(text(again)).toBe('每1小时一次，剩余CD：1时0分0秒')
    expect(more).toBe(0)
  })

  it('查看类命令不写库', async () => {
    await give('alice', 100)
    const written = db.rowsWritten
    for (const c of ['我的奴隶', '奴隶市场', '银行信息', '排位赛', '奴隶身价排行榜', '奴隶资金排行榜', '上周排行榜', '奴隶重置状态', '奴隶重置帮助', '奴隶帮助']) {
      await cmd(c)
    }
    expect(db.rowsWritten).toBe(written)
  })
})

describe('打工', () => {
  beforeEach(() => {
    config.poverty_count = 0 // 这组只验证打工，不让发指令前的跑路改变参与打工的名单。
  })

  it('尊贵的奴隶主没奴隶时收入更高，冷却 60 秒', async () => {
    config.slaveowner_users = ['alice']
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const s = await cmd('打工')
    // randInt(100, 2000) + randInt(floor(100/10), floor(100/5)) = 100 + 10
    expect(text(s)).toContain('您是尊贵的奴隶主')
    expect(text(s)).toContain('获得收入110金币')
    vi.setSystemTime(WED + 59 * 1000)
    // 冷却提示按身份说时长：尊贵的奴隶主是 60 秒那一档，不能写「每 1 小时一次」
    expect(text(await cmd('打工'))).toBe('每1分钟一次，剩余CD：1秒')
    vi.setSystemTime(WED + 61 * 1000)
    expect(text(await cmd('打工'))).toContain('当前共有220金币')
  })

  it('派奴隶打工：主人拿七成、奴隶拿三成写回自己的余额，主人和奴隶都涨身价', async () => {
    await give('alice', 1000)
    await give('s1', 0, '一号', { master: 'alice', data: { boughtAt: 1 } })
    // 一个奴隶、没搞砸、没开销，一共摇 5 次：依次是奴隶的基础收入、身价加成、搞砸判定、成功文案、开销判定
    const random = vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.5) // randInt(5, 20) = 13
      .mockReturnValueOnce(0.5) // 身价 100：randInt(6, 12) = 9
      .mockReturnValueOnce(0.5) // 搞砸判定得 6，没搞砸
      .mockReturnValueOnce(0) // 成功文案取第一条
      .mockReturnValueOnce(0.9) // 开销判定得 10，没有开销
    const [s, rows] = await run('打工')
    expect(random).toHaveBeenCalledTimes(5)
    // (5 + 8) + (6 + 3) = 22，主人拿 floor(22 × 0.7) = 15
    expect(text(s)).toContain('参加了网红主播的不要笑挑战。获得收入22金币（你15，他7）')
    expect(text(s)).toContain('你本次净得15金币（分成 − 开销），当前共有1015金币')
    // 报告末尾带一行主人自己的身价成长
    expect(text(s)).toMatch(/\n你的身价提升1，现在为101金币$/)
    expect(await player('alice')).toMatchObject({ currency: 1015, value: 101 })
    expect(await player('s1')).toMatchObject({ currency: 7, value: 101 })
    expect(rows).toBe(2) // 主人 + 参与打工的奴隶
  })

  it('奴隶搞砸：没收入、身价 −20（下限 10），主人照涨身价，还要付一笔开销', async () => {
    await give('alice', 1000)
    await give('s1', 0, '一号', { master: 'alice', data: { boughtAt: 1 } })
    await give('s2', 0, '二号', { master: 'alice', data: { boughtAt: 2 }, value: 25 })
    // 搞砸判定得 1、开销判定得 2、开销文案取第一条（15 金币）
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const [s, rows] = await run('打工')
    expect(text(s)).toContain('一分没挣着,【一号】身价下降100->80')
    expect(text(s)).toContain('一分没挣着,【二号】身价下降25->10')
    expect(text(s)).toContain('你为奴隶购买了新饰品，花费了15金币。')
    expect(text(s)).toContain('你本次净得-15金币（分成 − 开销），当前共有985金币')
    expect(text(s)).toMatch(/\n你的身价提升1，现在为101金币$/)
    expect(await player('alice')).toMatchObject({ currency: 985, value: 101 })
    expect(await player('s1')).toMatchObject({ currency: 0, value: 80 })
    expect(await player('s2')).toMatchObject({ currency: 0, value: 10 })
    expect(rows).toBe(3) // 主人 + 两个参与打工的奴隶
  })

  it('余额见底、开销扣不满：净得按余额的真实变动算，不显示扣不掉的负数', async () => {
    await give('alice', 5)
    await give('s1', 0, '一号', { master: 'alice', data: { boughtAt: 1 } })
    vi.spyOn(Math, 'random').mockReturnValue(0) // 搞砸 + 一笔 15 金币的开销
    const s = await cmd('打工')
    expect(text(s)).toContain('你本次净得-5金币（分成 − 开销），当前共有0金币')
    expect((await player('alice')).currency).toBe(0)

    // 已经是 0：一分没扣，净得就是 0
    vi.setSystemTime(WED + 2 * HOUR)
    expect(text(await cmd('打工'))).toContain('你本次净得0金币（分成 − 开销），当前共有0金币')
  })
})

describe('利息与银行', () => {
  it('金币就是银行余额：第一次写回时建银行，按当时的余额留下计息快照', async () => {
    await give('alice', 1110)
    await give('bob', 0, '鲍勃')
    vi.setSystemTime(WED + HOUR)
    await cmd('转账', '100', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(await player('alice')).toMatchObject({
      currency: 1000,
      data: { bank: { level: 1, limit: 1000, upgradePrice: 100, interestAt: WED + HOUR, interestBase: 1000, accrued: 0 } },
    })
    expect(raw('alice')?.data).not.toContain('balance')
    vi.setSystemTime(WED + 6 * HOUR)
    expect(text(await cmd('银行信息'))).toContain('可领利息：50金币') // 1000 × 1% × 5 小时
  })

  it('按整小时算：不满一小时没有，放到 24 小时封顶；查看不写库', async () => {
    await held('alice', 1000, WED, {}, '爱丽丝')
    vi.setSystemTime(WED + 30 * 60 * 1000)
    expect(text(await cmd('银行信息'))).toContain('可领利息：0金币')
    vi.setSystemTime(WED + 5 * HOUR + 30 * 60 * 1000)
    const [s, rows] = await run('银行信息')
    expect(text(s)).toContain('当前余额：1000金币')
    expect(text(s)).toContain('可领利息：50金币')
    expect(text(s)).toContain('利率说明：每小时1%，最多计算24小时')
    expect(rows).toBe(0)
    vi.setSystemTime(WED + 24 * HOUR)
    expect(text(await cmd('银行信息'))).toContain('可领利息：240金币')
    vi.setSystemTime(WED + 30 * HOUR)
    expect(text(await cmd('银行信息'))).toContain('可领利息：240金币')
  })

  it('超过 24 小时的部分不生息，领掉以后也不会补算', async () => {
    await held('alice', 1000)
    vi.setSystemTime(WED + 50 * HOUR)
    expect(text(await cmd('领取利息'))).toContain('成功领取利息240金币')
    vi.setSystemTime(WED + 60 * HOUR)
    // 从领取那一刻起算的 10 小时
    expect(text(await cmd('银行信息'))).toContain('可领利息：100金币')
  })

  it('余额超过计息额度时只按额度算', async () => {
    await held('alice', 5000)
    vi.setSystemTime(WED + 10 * HOUR)
    const s = text(await cmd('银行信息'))
    expect(s).toContain('当前余额：5000金币')
    expect(s).toContain('计息额度：1000金币（超出部分不计息）')
    expect(s).toContain('可领利息：100金币')
  })

  it('余额变了按快照算：先少后多，后到的钱只从到账那一刻起生息', async () => {
    await held('alice', 100)
    await give('bob', 990, '鲍勃')
    vi.setSystemTime(WED + 10 * HOUR)
    await cmd('转账', '900', { id: 'bob', name: '鲍勃', at: [{ id: 'alice', name: '爱丽丝' }] })
    expect(await player('alice')).toMatchObject({ currency: 1000, data: { bank: { interestBase: 1000, accrued: 10 } } })
    vi.setSystemTime(WED + 20 * HOUR)
    // 前 10 小时只有 100 在生息（10），后 10 小时才是 1000（100）；不是 1000 × 20 小时的 200
    expect(text(await cmd('银行信息'))).toContain('可领利息：110金币')
  })

  it('/领取利息 入账并清零；再领（/领取奖金）提示没有可领的', async () => {
    await held('alice', 1000)
    vi.setSystemTime(WED + 10 * HOUR)
    const [s, rows] = await run('领取利息')
    expect(text(s)).toBe('成功领取利息100金币\n当前余额：1100金币')
    expect(rows).toBe(1)
    // 计息基数还是额度：余额 1100 里只有 1000 生息
    expect(await player('alice')).toMatchObject({ currency: 1100, data: { bank: { accrued: 0, interestBase: 1000 } } })

    const [again, more] = await run('领取奖金')
    expect(text(again)).toBe('当前没有可领取的利息，每小时结算一次')
    expect(more).toBe(0)
    vi.setSystemTime(WED + 11 * HOUR)
    expect(text(await cmd('银行信息'))).toContain('可领利息：10金币')
  })

  it('/升级信用：等级 +1、计息额度 1250、下次费用 120，防盗率跟着涨', async () => {
    await give('alice', 1000)
    const [s, rows] = await run('升级信用')
    expect(text(s)).toContain('当前信用等级：2\n当前计息额度：1250金币\n防盗率：20%\n下次升级费用：120金币\n当前余额：900金币')
    expect(await player('alice')).toMatchObject({ currency: 900, data: { bank: { level: 2, limit: 1250, upgradePrice: 120 } } })
    expect(rows).toBe(1)
    vi.setSystemTime(WED + 10 * HOUR)
    // 升级那一下余额变成 900，之后的利息按它算
    expect(text(await cmd('银行信息'))).toContain('可领利息：90金币')
  })

  it('一键升级信用：钱够就一直升', async () => {
    await give('alice', 1000)
    // 100 + 120 + 144 + 172 + 206 + 247 = 989，下一档 296 买不起
    const s = text(await cmd('一键升级信用'))
    expect(s).toContain('共升级 6 次')
    expect(s).toContain('当前信用等级：Lv.7')
    expect(s).toContain('总花费：989金币')
    expect(s).toContain('剩余余额：11金币')
    expect(s).toContain('下次升级费用：296金币')
    expect(s).toContain('当前计息额度：3812金币')
  })

  it('/银行信息 显示防盗率：每级 10%，最多 80%', async () => {
    await held('alice', 100, WED, {}, '爱丽丝')
    expect(text(await cmd('银行信息'))).toContain('信用等级：1\n')
    expect(text(await cmd('银行信息'))).toContain('防盗率：10%')
    await held('alice', 100, WED, { level: 9 }, '爱丽丝')
    expect(text(await cmd('银行信息'))).toContain('防盗率：80%')
  })

  it('旧数据：data.bank.balance 里的存款读出来就在余额里，写回一次后落盘', async () => {
    await give('old', 500, '老王', {
      data: { bank: { balance: 400, level: 2, limit: 1250, upgradePrice: 120, interestAt: WED - 10 * HOUR, accrued: 3 } },
    })
    expect(await player('old')).toMatchObject({ currency: 900, data: { bank: { level: 2, limit: 1250, interestBase: 400, accrued: 3 } } })
    // 读的时候只是投影，不单独写库
    expect(JSON.parse(raw('old')!.data).bank.balance).toBe(400)
    expect(text(await cmd('银行信息', '', { id: 'old', name: '老王' }))).toContain('当前余额：900金币')
    expect(JSON.parse(raw('old')!.data).bank.balance).toBe(400)

    // 任意一次写回：这笔存款从上次结算起一直在手里，利息接着算（400 × 1% × 10 小时 + 原有的 3）
    expect(text(await cmd('领取利息', '', { id: 'old', name: '老王' }))).toContain('成功领取利息43金币')
    const data = JSON.parse(raw('old')!.data)
    expect(data.bank).not.toHaveProperty('balance')
    expect(data.bank).toMatchObject({ level: 2, limit: 1250, upgradePrice: 120, interestBase: 943 })
  })
})

describe('实时身价', () => {
  it('市场、银行、奴隶名册与两期榜单共用实时身价，市场编号仍按基础身价', async () => {
    await give('alice', 1000, '爱丽丝', { master: 'carol' }) // 100 +10 -8 +12（五个直属，封顶）= 114
    await give('bob', 500, '鲍勃', { value: 115 })
    await give('carol', 500, '卡罗尔', { value: 113 }) // 113 +3（只计爱丽丝，不计她名下的人）= 116
    for (let i = 1; i <= 5; i++) await give(`s${i}`, 500, `群友${i}`, { master: 'alice', data: { boughtAt: i } })
    await give('grandchild', 500, '下一级', { master: 's1' }) // 群友1：100 -8 +3 = 95
    const observer = { id: 'spectator' }

    expect((await marketEntries(observer)).slice(0, 3)).toEqual([
      expect.stringMatching(/^1\. 鲍勃\s+💰115 \(0\)/),
      expect.stringMatching(/^2\. 卡罗尔\s+💰116 \(\+3\)/),
      expect.stringMatching(/^3\. 爱丽丝\s+💰114 \(\+14\)\s+👑卡罗尔$/),
    ])
    const bank = text(await cmd('银行信息'))
    expect(bank).toContain('基础身价：100金币')
    expect(bank).toContain('当前身价：114金币')
    const personal = text(await cmd('我的奴隶'))
    expect(personal).toContain('当前身价: 114\n拥有奴隶数量: 5')
    expect(personal).toMatch(/^1\. 群友1\s+基础身价: 100\s+当前身价: 95$/m)

    const ranks = /🥇 卡罗尔 - 116💎\n🥈 鲍勃 - 115💎\n🥉 爱丽丝 - 114💎\n4\. 群友1 - 95💎/
    expect(text(await cmd('奴隶身价排行榜', '', observer))).toMatch(ranks)
    vi.setSystemTime(MONDAY)
    await cmd('银行信息', '', observer) // 触发换期，旧期玩家行仍在市场里，但关系不能带入新期。
    expect(await marketEntries(observer)).toContainEqual(expect.stringMatching(/^1\. 爱丽丝\s+💰90 \(-10\)\s+👑自由身$/))
    expect(text(await cmd('上周排行榜', '', observer))).toMatch(ranks)
  })

  it('转账后市场和银行实时刷新报价，市场编号和基础身价不变', async () => {
    await give('alice', 500, '爱丽丝')
    await give('bob', 0, '鲍勃')
    await give('donor', 2200, '转账人')
    const bob = { id: 'bob', name: '鲍勃' }

    expect(await marketEntries()).toEqual([
      expect.stringMatching(/^1\. 爱丽丝\s+💰100 \(0\)\s/),
      expect.stringMatching(/^2\. 鲍勃\s+💰90 \(-10\)\s/),
      expect.stringMatching(/^3\. 转账人\s+💰120 \(\+20\)\s/),
    ])
    expect(text(await cmd('银行信息', '', bob))).toContain('当前身价：90金币')

    expect(text(await cmd('转账', '1500', { id: 'donor', name: '转账人', at: [bob] }))).toContain('成功转账1500金币给鲍勃')
    expect(await marketEntries()).toEqual([
      expect.stringMatching(/^1\. 爱丽丝\s+💰100 \(0\)\s/),
      expect.stringMatching(/^2\. 鲍勃\s+💰120 \(\+20\)\s/),
      expect.stringMatching(/^3\. 转账人\s+💰101 \(\+1\)\s/),
    ])
    const bank = text(await cmd('银行信息', '', bob))
    expect(bank).toContain('基础身价：100金币')
    expect(bank).toContain('当前身价：120金币')
    const personal = text(await cmd('我的奴隶', '', bob))
    expect(personal).toContain('基础身价: 100')
    expect(personal).toContain('当前身价: 120')
    expect(raw('bob')).toMatchObject({ currency: 1500, value: 100 })

    const url = 'https://t2i.example/text2img/data/market.jpeg'
    const renderUrl = vi.fn<(html: string) => Promise<{ url: string }>>().mockResolvedValue({ url })
    services = { t2i: { renderUrl } }
    expect((await cmd('奴隶市场')).replies).toEqual([{ image: { url } }])
    const html = renderUrl.mock.calls[0]![0]
    const cards = [...html.matchAll(/class="no">(\d+)<[\s\S]*?👤 ([^<]+)<[\s\S]*?当前身价: ([\d.]+)</g)]
      .map(([, number, name, quote]) => [number, name, quote])
    expect(cards).toEqual([['1', '爱丽丝', '100'], ['2', '鲍勃', '120'], ['3', '转账人', '101']])
    expect(html).toContain('按购买时的当前身价结算')
    expect(html).toContain('另付 10% 手续费')
    expect(html).toContain('/购买奴隶 @群友')
  })

  it('强制购买提交前只改一条直属关系，也会重算扣款前身价，分账与入池只结算一次', async () => {
    await give('alice', 2000, '爱丽丝')
    await give('carol', 500, '卡罗尔', { value: 135 })
    await give('bob', 750, '鲍勃', { master: 'carol' })
    await give('child', 0, '群友')
    for (const id of ['low1', 'low2', 'low3']) await give(id, 0, id, { value: 75 }) // 使用默认贫困线且交易双方都不入线。
    const bob = { id: 'bob', name: '鲍勃' }
    const changeMaster = db.sqlite.prepare('UPDATE p_slavemarket_players SET master = ?, ver = ver + 1 WHERE group_id = ? AND user_id = ?')
    let concurrentMaster: string | undefined = 'bob'
    const realRun = db.run.bind(db)
    db.run = async (sql, ...params) => {
      if (concurrentMaster !== undefined && sql.includes('INSERT INTO {players}')) {
        changeMaster.run(concurrentMaster, G, 'child') // 买卖双方与原主版本都不变。
        concurrentMaster = undefined
      }
      return realRun(sql, ...params)
    }

    // 强制购买按提交时身价 ×2：鲍勃的直属从 0 变 1，报价从 97 变为 100，价格从 194 变为 200。
    const [buy, buyRows] = await run('强制购买', '', { id: 'alice', name: '爱丽丝', at: [bob] })
    expect(concurrentMaster).toBeUndefined()
    expect(text(buy)).toContain('强制买下了鲍勃！花费了200.00金币（手续费20.00进群奖池），还剩1780.00金币')
    expect(text(buy)).toContain('卡罗尔获得了200.00金币，现在拥有700.00金币')
    expect(text(buy)).toContain('鲍勃额外获得了20.00金币，现在拥有770.00金币')
    expect(raw('alice')?.currency).toBe(1780)
    expect(raw('carol')?.currency).toBe(700)
    expect(raw('bob')).toMatchObject({ currency: 770, master: 'alice', value: 95 })
    expect(raw('child')?.master).toBe('bob')
    expect(await fund()).toBe(20)
    expect(buyRows).toBe(4)

    // 只解绑 Bob 的直属群友，报价从 95.4 变为 92.4；不能用支付赎金后的余额或自由身身份再算。
    concurrentMaster = ''
    const [redeem, redeemRows] = await run('赎身', '', bob)
    expect(concurrentMaster).toBeUndefined()
    expect(text(redeem)).toContain('成功以138.6金币买回了自己！')
    expect(text(redeem)).toContain('92.4金币归爱丽丝（现在拥有1872.4金币），46.2金币进了群奖池')
    expect(raw('alice')?.currency).toBe(1872.4)
    expect(raw('bob')).toMatchObject({ currency: 631.4, master: '', value: 114 })
    expect(raw('child')?.master).toBe('')
    expect(await fund()).toBe(66.2)
    expect(redeemRows).toBe(3)
  })

  it('购买和赎身撞上并发余额变化时按最新扣款前报价，分账、奖池都只结算一次', async () => {
    await give('alice', 2000, '爱丽丝')
    await give('bob', 500, '鲍勃')
    for (const id of ['low1', 'low2', 'low3']) await give(id, 0, id, { value: 75 }) // 让买家不落进默认的最低三位
    const bob = { id: 'bob', name: '鲍勃' }

    // 每次在第一次保存之前模拟别的命令改变了鲍勃的余额，迫使 CAS 失败后重读。
    const realRun = db.run.bind(db)
    let concurrentBalance: number | undefined = 1000
    let conflicts = 0
    db.run = async (sql, ...params) => {
      if (concurrentBalance !== undefined && sql.includes('INSERT INTO {players}')) {
        db.sqlite.prepare('UPDATE p_slavemarket_players SET currency = ?, ver = ver + 1 WHERE group_id = ? AND user_id = ?')
          .run(concurrentBalance, G, 'bob')
        concurrentBalance = undefined
        conflicts++
      }
      return realRun(sql, ...params)
    }

    // 2 号报价原是 100，重试时按余额 1000 报价 110，不能用收到购买款后的 1110 算价。
    const [buy, buyRows] = await run('购买奴隶', '2')
    expect(conflicts).toBe(1)
    expect(text(buy)).toContain('成功购买了鲍勃！花费了110.00金币（手续费11.00进群奖池），还剩1879.00金币')
    expect(text(buy)).toContain('鲍勃获得了110.00金币，现在拥有1110.00金币，基础身价下降100.00->95.00')
    expect(raw('bob')).toMatchObject({ master: 'alice', currency: 1110, value: 95 })
    expect(raw('alice')?.currency).toBe(1879)
    expect(await fund()).toBe(11)
    expect(buyRows).toBe(3)

    // 原报价 99.2，重试时按余额 750 报价 92；扣完只剩 612，不能再用那笔余额算主人的分账。
    concurrentBalance = 750
    const [redeem, redeemRows] = await run('赎身', '', bob)
    expect(conflicts).toBe(2)
    expect(text(redeem)).toContain('成功以138金币买回了自己！')
    expect(text(redeem)).toContain('你支付的138金币中，92金币归爱丽丝（现在拥有1971金币），46金币进了群奖池')
    expect(raw('bob')).toMatchObject({ master: '', currency: 612, value: 114 })
    expect(raw('alice')?.currency).toBe(1971)
    expect(await fund()).toBe(57)
    expect(redeemRows).toBe(3)
  })
})

describe('买卖', () => {
  beforeEach(() => {
    // 固定价用例专测分账、购买冷却和序号，不让实时调整改动基础成交价。
    config.balance_value_slope = 0
    config.master_value_penalty = 0
    config.direct_slave_value_bonus = 0
  })

  it('@ 群友购买：全款给被买的人，买方另付手续费进群奖池，被买的人身价 ×0.95', async () => {
    await give('alice', 1000)
    await give('bob', 0, '鲍勃')
    const [bought, rows] = await run('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(bought)).toContain('成功购买了鲍勃！花费了100.00金币（手续费10.00进群奖池），还剩890.00金币')
    expect(text(bought)).toContain('鲍勃获得了100.00金币，现在拥有100.00金币，基础身价下降100.00->95.00')
    expect(await player('bob')).toMatchObject({ master: 'alice', currency: 100, value: 95 })
    expect((await player('alice')).currency).toBe(1000 - 100 - 10)
    expect(await fund()).toBe(10)
    expect(rows).toBe(3) // 买方、被买的人、奖池
  })

  it('有主的奴隶不能直接买：提示求购 / 强买；强制购买全款给原主人', async () => {
    await give('alice', 1000, '爱丽丝')
    await give('carol', 1000, '卡罗尔')
    await give('bob', 0, '鲍勃')
    await cmd('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    const [blocked, blockedRows] = await run('购买奴隶', '', { id: 'carol', name: '卡罗尔', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(blocked)).toContain('对方已经有主人了')
    expect(text(blocked)).toContain('/请求购买')
    expect(text(blocked)).toContain('/强制购买')
    expect(blockedRows).toBe(0)

    const [stolen, rows] = await run('强制购买', '', { id: 'carol', name: '卡罗尔', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(stolen)).toContain('强制买下了鲍勃！花费了190.00金币（手续费19.00进群奖池），还剩791.00金币')
    expect(text(stolen)).toContain('爱丽丝获得了190.00金币，现在拥有1080.00金币')
    expect(text(stolen)).toContain('鲍勃额外获得了19.00金币，现在拥有119.00金币')
    expect(await player('bob')).toMatchObject({ master: 'carol', currency: 100 + 19, value: 90.25 })
    expect((await player('alice')).currency).toBe(1000 - 110 + 190)
    expect((await player('carol')).currency).toBe(1000 - 190 - 19)
    expect(await fund()).toBe(10 + 19)
    expect(rows).toBe(4) // 买方、被买的人、原主人、奖池
  })

  it('写回撞上并发：整条不写、重算一次，钱只扣一遍、奖池只进一遍', async () => {
    await give('alice', 1000)
    await give('bob', 0, '鲍勃')
    // 第一次写玩家行之前，假装有人先改了 bob 那一行（版本号 +1），这一条语句的校验就过不了
    const realRun = db.run.bind(db)
    let bumped = false
    db.run = async (sql, ...params) => {
      if (!bumped && sql.includes('INSERT INTO {players}')) {
        bumped = true
        db.sqlite.prepare('UPDATE p_slavemarket_players SET ver = ver + 1 WHERE group_id = ? AND user_id = ?').run(G, 'bob')
      }
      return realRun(sql, ...params)
    }
    const [s, rows] = await run('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(bumped).toBe(true)
    expect(text(s)).toContain('成功购买了鲍勃！花费了100.00金币（手续费10.00进群奖池），还剩890.00金币')
    expect((await player('alice')).currency).toBe(890)
    expect(await player('bob')).toMatchObject({ master: 'alice', currency: 100, value: 95 })
    expect(await fund()).toBe(10)
    expect(rows).toBe(3) // 没写进去的那一次不算：最后还是买方、被买的人、奖池各一行
  })

  it('买不起就不写库、不入池', async () => {
    await give('alice', 100)
    await give('bob', 0, '鲍勃')
    const [s, rows] = await run('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toBe('你买不起！需要110.00金币（含手续费10.00）')
    expect(rows).toBe(0)
    expect((await player('bob')).master).toBe('')
    expect(await fund()).toBe(0)
  })

  it('被买的人身价掉到下限（10）就不再掉，文案说「身价不变」', async () => {
    await give('alice', 1000)
    await give('bob', 0, '鲍勃', { value: 15 })
    await give('carol', 0, '卡罗尔', { value: 10 })
    await give('dave', 1000, '戴夫')
    const first = await cmd('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(first)).toContain('身价下降15.00->14.25')
    const second = await cmd('购买奴隶', '', { id: 'dave', name: '戴夫', at: [{ id: 'carol', name: '卡罗尔' }] })
    expect(text(second)).toContain('身价不变，仍是10.00')
    expect((await player('bob')).value).toBe(14.25)
    expect((await player('carol')).value).toBe(10)
  })

  it('面板把被买者的身价变化配成正数：文案说「身价上涨」', async () => {
    config.purchase_value_change = 0.1
    await give('alice', 1000)
    await give('bob', 0, '鲍勃')
    const s = await cmd('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toContain('身价上涨100.00->110.00')
    expect((await player('bob')).value).toBe(110)
  })

  it('市场文字版：手续费和贫困提示另起一行，保留基础身价编号和贫困标记', async () => {
    config.purchase_tax_rate = 0.2
    await give('alice', 100, '爱丽丝')
    await give('bob', 0, '鲍勃', { value: 95 })
    await give('carol', 0, '卡罗尔', { value: 90 })
    await give('dave', 0, '戴夫', { value: 80 })
    await give('eve', 0, '伊芙', { value: 70 })
    const lines = text(await cmd('奴隶市场')).split('\n')
    expect(lines[0]).toBe('✨ 奴隶市场 ✨')
    expect(lines[1]).toBe('编号按基础身价从高到低排 · 显示当前身价，按购买时的当前身价结算')
    expect(lines[2]).toBe('另付 20% 手续费进群奖池 · ⚠贫困线的人不能购买奴隶')
    expect(lines.at(-1)).toBe('自由身：/购买奴隶 @群友 或 编号；有主的：/请求购买 编号 价格，或 /强制购买 编号')
    const entries = lines.slice(3, -1)
    expect(entries).toHaveLength(5)
    expect(entries[0]).toMatch(/^1\. 爱丽丝\s+💰100 \(0\)\s+👑自由身$/)
    // 只有 100 恰好等于零余额初始价；其余 4 个只取最低的 3 个：95 的不在贫困线里
    expect(entries[1]).toMatch(/^2\. 鲍勃\s+💰95 \(0\)\s+👑自由身$/)
    expect(entries[2]).toMatch(/^3\. 卡罗尔\s+💰90 \(0\) ⚠贫困/)
    expect(entries[3]).toMatch(/^4\. 戴夫\s+💰80 \(0\) ⚠贫困/)
    expect(entries[4]).toMatch(/^5\. 伊芙\s+💰70 \(0\) ⚠贫困/)
  })

  it('市场顶部提示：贫困线关着就不提贫困线', async () => {
    config.poverty_count = 0
    await give('alice', 100, '爱丽丝')
    const tip = text(await cmd('奴隶市场')).split('\n')[2]
    expect(tip).toBe('另付 10% 手续费进群奖池')
  })

  it('市场顶部提示：手续费配成 0 就不提手续费，购买也不入池', async () => {
    config.purchase_tax_rate = 0
    await give('alice', 1000)
    await give('bob', 0, '鲍勃')
    const tip = text(await cmd('奴隶市场')).split('\n')[2]
    expect(tip).toBe('⚠贫困线的人不能购买奴隶')
    const [s, rows] = await run('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toMatch(/花费了100\.00金币.*还剩900\.00金币/)
    expect(rows).toBe(2) // 没有税就不碰奖池那一行
    expect(await fund()).toBe(0)
  })

  it('群消息真实的 mentions 形状：member_openid / nickname，@ 机器人的那项 is_you（旧版框架的 session.mentions 是空 id）', async () => {
    await give('C3C941CFA01119A4A1373CC51055C2A3', 1000, '随风潜入夜')
    const s = await runCommand(plugin, '购买奴隶', '', {
      session: {
        targetId: G,
        userId: 'C3C941CFA01119A4A1373CC51055C2A3',
        userName: '随风潜入夜',
        // 旧版框架只读 id / username，群里拿到的就是这样
        mentions: [
          { id: '', username: '', bot: false },
          { id: '', username: '', bot: false },
        ],
        raw: {
          content: '<@0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F> /购买奴隶 <@A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1>',
          mentions: [
            { scope: 'single', member_openid: '0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F', nickname: '机器人', is_you: true },
            { scope: 'single', member_openid: 'A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1', nickname: '小明', bot: false, is_you: false },
          ],
        },
      },
      ctx: { db, config, services },
    })
    expect(text(s)).toContain('成功购买了小明！')
    expect((await player('A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1')).master).toBe('C3C941CFA01119A4A1373CC51055C2A3')
  })

  describe('没开全量消息的群：被 @ 的群友只在正文里', () => {
    const ME = 'C3C941CFA01119A4A1373CC51055C2A3'
    const BOT = '0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F'
    const TARGET = 'A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1'
    const buy = (content: string, mentions?: unknown[]) =>
      runCommand(plugin, '购买奴隶', '', {
        session: { targetId: G, userId: ME, userName: '随风潜入夜', mentions: [], raw: { content, ...(mentions ? { mentions } : {}) } },
        ctx: { db, config, services },
      })

    it('mentions 一项都没有：认正文里命令后面的 <@…>，命令前面那个当作在叫机器人', async () => {
      await give(ME, 1000)
      expect(text(await buy(`<@${BOT}> 购买奴隶 <@${TARGET}>`))).toContain('成功购买了群友A1A1！')
      expect((await player(TARGET)).master).toBe(ME)
    })

    it('mentions 里只有 @ 机器人那一项', async () => {
      await give(ME, 1000)
      const reply = text(await buy(`<@${BOT}> /购买奴隶 <@${TARGET}>`, [{ id: BOT, username: '机器人', bot: true, is_you: true }]))
      expect(reply).toContain('成功购买了群友A1A1！')
    })

    it('只 @ 了机器人：不会把机器人当成目标', async () => {
      await give(ME, 1000)
      expect(text(await buy(`<@${BOT}> 购买奴隶`))).toContain('请 @ 要购买的群友')
    })
  })

  it('按市场编号购买；不能买自己、不能买自己的主人；购买冷却 1 小时', async () => {
    await give('alice', 1000)
    await give('bob', 0)
    await give('carol', 0)
    // 市场按身价排，都是 100 时按 openid：alice、bob、carol
    expect(text(await cmd('购买奴隶', '1'))).toBe('不可以购买自己捏~')
    expect(text(await cmd('购买奴隶', '2'))).toContain('成功购买了bob')
    // bob 身价掉到 95 排到最后，carol 成了 2 号；但还在购买冷却里
    expect(text(await cmd('购买奴隶', '2'))).toContain('购买冷却中')
    expect((await player('carol')).master).toBe('')

    await give('bob', 1000)
    vi.setSystemTime(WED + 2 * HOUR)
    expect(text(await cmd('购买奴隶', '2'))).toContain('成功购买了carol')
    const reply = text(await cmd('购买奴隶', '', { id: 'bob', at: [{ id: 'alice' }] }))
    expect(reply).not.toContain('成功')
  })

  it('我的奴隶按买下的先后编号，序号能直接用', async () => {
    await give('alice', 10000)
    for (const [i, id] of ['s1', 's2'].entries()) {
      vi.setSystemTime(WED + i * 2 * HOUR)
      await cmd('购买奴隶', '', { id: 'alice', at: [{ id, name: id.toUpperCase() }] })
    }
    const list = text(await cmd('我的奴隶'))
    expect(list).toMatch(/1\. S1[\s\S]*2\. S2/)
    expect(text(await cmd('放生奴隶', '2'))).toBe('成功放生了S2，按实时身价的 50% 返还了你 47.50 金币')
    expect((await player('s2')).master).toBe('')
    expect((await player('alice')).currency).toBe(10000 - 110 - 110 + 47.5)
  })
})

describe('拍卖与求购', () => {
  beforeEach(() => {
    // 固定价用例：实时身价就是基础身价，贫困线不干扰交易。
    config.balance_value_slope = 0
    config.master_value_penalty = 0
    config.direct_slave_value_bonus = 0
    config.poverty_count = 0
  })

  async function setupTrade() {
    await give('seller', 1000, '卖家')
    await give('slave1', 0, '奴隶', { master: 'seller' })
    await give('buyer', 1000, '买家')
    await give('buyer2', 1000, '买家2')
  }

  /** 用能拿到 ctx 的方式跑命令：主动消息要检查 ctx.api.sendMessage 的调用 */
  async function cmdApi(command: string, args = '', who: Who = { id: 'alice', name: '爱丽丝' }) {
    const session = createMockSession(sessionOf(command, args, who))
    const ctx = createMockContext(plugin, { db, config, services })
    const send = vi.spyOn(ctx.api, 'sendMessage')
    await invoke(command, args, session, ctx)
    return { session, send }
  }

  const listCard = async () => keyboardReply(await cmd('拍卖奴隶', '1 150', { id: 'seller', name: '卖家' }))

  it('拍卖挂价受区间限制；按钮成交后钱、手续费、主仆关系和身价都对', async () => {
    await setupTrade()
    let [s, rows] = await run('拍卖奴隶', '1 49', { id: 'seller', name: '卖家' })
    expect(text(s)).toContain('挂价要在 50~200 金币之间')
    expect(rows).toBe(0)
    ;[s, rows] = await run('拍卖奴隶', '1 201', { id: 'seller', name: '卖家' })
    expect(text(s)).toContain('挂价要在 50~200 金币之间')
    expect(rows).toBe(0)
    ;[s, rows] = await run('拍卖奴隶', '1 150', { id: 'seller', name: '卖家' })
    expect(rows).toBe(1)

    const card = keyboardReply(s)
    expect(card.content).toContain('拍卖 · 卖家 的 奴隶')
    expect(card.content).toContain('挂价 150.00 金币')
    expect(card.buttons[0]![0]!.render_data.label).toBe('购买')
    const data = card.buttons[0]![0]!.action.data!
    // QQ 的按钮 data 有长度上限，新加的字段别把载荷撑爆
    expect(data.length).toBeLessThanOrEqual(64)
    const click = await press(data, { id: 'buyer', buttonId: 'slave_trade_1' })
    expect(text(click.session)).toContain('成功从卖家的拍卖买下了奴隶！')
    expect(await player('slave1')).toMatchObject({ master: 'buyer', value: 95, currency: 15 })
    expect((await player('buyer')).currency).toBe(1000 - 150 - 15)
    expect((await player('seller')).currency).toBe(1150)
    expect(await fund()).toBe(15)

    // 同一张卡片再点一次：拍卖已经清掉
    const again = await press(data, { id: 'buyer', buttonId: 'slave_trade_1' })
    expect(text(again.session)).toContain('已经结束或不存在')
  })

  it('拍卖卡片：卖家不能买自己的，不能移到别的群点，过期也不能点', async () => {
    await setupTrade()
    const { buttons } = await listCard()
    const data = buttons[0]![0]!.action.data!
    expect(text((await press(data, { id: 'seller', buttonId: 'slave_trade_1' })).session)).toBe('你已经是他的主人了')
    const wrongGroup = await press(data, { id: 'buyer', buttonId: 'slave_trade_1', targetId: 'OTHER' })
    expect(wrongGroup.code).toBe(4)
    vi.setSystemTime(WED + 6 * 60 * 1000)
    expect(text((await press(data, { id: 'buyer', buttonId: 'slave_trade_1' })).session)).toContain('已经过期')
    expect(text(await cmd('取消拍卖', '1', { id: 'seller', name: '卖家' }))).toBe('这个奴隶的拍卖已经过期了，已清理')
  })

  it('拍卖卡片发不出按键时退回文字并说明原因，拍卖照样生效', async () => {
    await setupTrade()
    const s = await cmdNoKeyboard('拍卖奴隶', '1 150', { id: 'seller', name: '卖家' })
    expect(text(s)).toContain('按键没发出去')
    expect(text(s)).toContain('没有 markdown 权限')
    expect(text(s)).toContain('/拍卖购买')
    expect((await player('slave1')).data.auction).toBeDefined()
  })

  it('拍卖列表和打字购买；卖家可以撤拍', async () => {
    await setupTrade()
    await cmd('拍卖奴隶', '1 120', { id: 'seller', name: '卖家' })
    const market = text(await cmd('奴隶市场'))
    const line = market.split('\n').find((l) => /^\d+\. 奴隶\s/.test(l))!
    const no = /^(\d+)\./.exec(line)![1]

    // 行首用 [编号] 而不是 `编号.`：markdown 会把 `4.` 当成有序列表从 1 重新编号
    const card = keyboardReply(await cmd('拍卖列表', '', { id: 'buyer' }))
    expect(card.content).toContain('🔨 在售拍卖')
    expect(card.content).toContain('挂价 120.00 金币')
    expect(card.content).toContain(`[${no}] 奴隶`)
    expect(card.buttons[0]![0]!.render_data.label).toBe(`买${no}`)

    expect(text(await cmd('拍卖购买', no, { id: 'buyer' }))).toContain('成功从卖家的拍卖买下了奴隶')
    expect((await player('slave1')).master).toBe('buyer')

    await give('slave2', 0, '奴隶2', { master: 'seller' })
    await cmd('拍卖奴隶', '150', { id: 'seller', name: '卖家', at: [{ id: 'slave2', name: '奴隶2' }] })
    // 挂拍用 @ 时价格还是第一个数字
    expect(text(await cmd('取消拍卖', '', { id: 'seller', at: [{ id: 'slave2', name: '奴隶2' }] }))).toBe('取消了奴隶2的拍卖')
    expect(text(await cmd('拍卖列表', '', { id: 'buyer' }))).toBe('现在没有在售的拍卖。发 /拍卖奴隶 序号 价格 挂一个吧')
  })

  it('请求购买：低于下限拒绝；有效请求冻结价格 + 手续费并主动通知主人', async () => {
    await setupTrade()
    const [low, lowRows] = await run('请求购买', '49', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect(text(low)).toContain('出价太低了：至少 50 金币')
    expect(lowRows).toBe(0)

    const { session, send } = await cmdApi('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect(text(session)).toContain('已向卖家发出求购')
    expect(text(session)).toContain('已冻结 66.00 金币')
    expect((await player('buyer')).currency).toBe(934)
    expect((await player('buyer')).data.escrow).toMatchObject({ target: 'slave1', amount: 66 })
    expect((await player('slave1')).data.offers).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(1)
    const [target, message] = send.mock.calls[0]!
    expect(target).toEqual({ scene: 'group', id: G })
    const notice = message as { markdown: { content: string }; keyboard: { content: { rows: Array<{ buttons: Array<{ render_data: { label: string } }> }> } } }
    expect(notice.markdown.content).toContain('<@seller>')
    expect(notice.markdown.content).toContain('出价 60.00 金币')
    expect(notice.keyboard.content.rows[0]!.buttons.map((b) => b.render_data.label)).toEqual(['接受', '拒绝'])
  })

  it('主人接受求购：钱给主人、手续费进奖池、其他买家的冻结退回', async () => {
    await setupTrade()
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    await cmd('请求购买', '70', { id: 'buyer2', name: '买家2', at: [{ id: 'slave1', name: '奴隶' }] })
    expect((await player('buyer2')).currency).toBe(923)

    const card = keyboardReply(await cmd('购买请求', '', { id: 'seller', name: '卖家' }))
    expect(card.content).toContain('买家 出价 60.00')
    expect(card.content).toContain('买家2 出价 70.00')
    const acceptData = card.buttons[0]![0]!.action.data!
    expect(acceptData.length).toBeLessThanOrEqual(64)
    // 只有主人能点；别的买家点同一张卡会被拒
    expect(text((await press(acceptData, { id: 'buyer2', buttonId: 'slave_trade_1' })).session)).toBe('这条求购只能由主人处理')
    const accepted = await press(acceptData, { id: 'seller', buttonId: 'slave_trade_1' })
    expect(text(accepted.session)).toContain('已接受买家的求购')
    expect((await player('seller')).currency).toBe(1060)
    expect((await player('buyer')).currency).toBe(934)
    expect((await player('buyer')).data.escrow).toBeUndefined()
    expect((await player('buyer2')).currency).toBe(1000)
    expect((await player('buyer2')).data.escrow).toBeUndefined()
    expect(await player('slave1')).toMatchObject({ master: 'buyer', value: 95, currency: 6 })
    expect((await player('slave1')).data.offers).toBeUndefined()
    expect(await fund()).toBe(6)
  })

  it('多个奴隶的求购卡片按各自奴隶的序号解析，不会点错', async () => {
    await give('seller', 1000, '卖家')
    await give('slave1', 0, '奴隶1', { master: 'seller' })
    await give('slave2', 0, '奴隶2', { master: 'seller' })
    await give('buyer', 1000, '买家')
    await give('buyer2', 1000, '买家2')
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶1' }] })
    await cmd('请求购买', '70', { id: 'buyer2', name: '买家2', at: [{ id: 'slave2', name: '奴隶2' }] })
    const card = keyboardReply(await cmd('购买请求', '', { id: 'seller', name: '卖家' }))
    expect(card.content).toContain('奴隶1')
    expect(card.content).toContain('奴隶2')
    const acceptSecond = card.buttons[1]![0]!.action.data!
    expect(text((await press(acceptSecond, { id: 'seller', buttonId: 'slave_trade_3' })).session)).toContain('已接受买家2的求购')
    expect((await player('slave2')).master).toBe('buyer2')
    expect((await player('slave1')).master).toBe('seller')
    expect((await player('seller')).currency).toBe(1070)
    expect((await player('buyer2')).data.escrow).toBeUndefined()
    expect((await player('buyer')).data.escrow).toBeDefined()
  })

  it('求购拒绝和主动取消都会退回冻结', async () => {
    await setupTrade()
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    const card = keyboardReply(await cmd('购买请求', '', { id: 'seller', name: '卖家' }))
    const rejectData = card.buttons[0]![1]!.action.data!
    expect(text((await press(rejectData, { id: 'seller', buttonId: 'slave_trade_2' })).session)).toContain('已拒绝买家的求购，退回 66.00 金币')
    expect((await player('buyer')).currency).toBe(1000)
    expect((await player('buyer')).data.escrow).toBeUndefined()
    expect((await player('slave1')).data.offers).toBeUndefined()

    vi.setSystemTime(WED + HOUR)
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect(text(await cmd('取消请求', '', { id: 'buyer' }))).toBe('已取消求购，退回 66.00 金币')
    expect((await player('buyer')).currency).toBe(1000)
    expect((await player('buyer')).data.escrow).toBeUndefined()
  })

  it('求购过期：买家下次操作退回冻结，主人接受旧按钮失败', async () => {
    await setupTrade()
    const { send } = await cmdApi('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    const message = send.mock.calls[0]![1] as {
      keyboard: { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } }
    }
    const acceptData = message.keyboard.content.rows[0]!.buttons[0]!.action.data

    vi.setSystemTime(WED + 6 * 60 * 1000)
    expect(text(await cmd('银行信息', '', { id: 'buyer' }))).toContain('当前余额：1000金币')
    expect((await player('buyer')).data.escrow).toBeUndefined()
    expect(text((await press(acceptData, { id: 'seller', buttonId: 'slave_trade_1' })).session)).toContain('已经过期')
  })

  it('主动消息发不出去时，求购照样挂起，提示用 /购买请求', async () => {
    await setupTrade()
    const session = createMockSession(sessionOf('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] }))
    const ctx = createMockContext(plugin, { db, config, services })
    vi.spyOn(ctx.api, 'sendMessage').mockResolvedValue({ ok: false, status: 0, error: '无权限', raw: null })
    await invoke('请求购买', '60', session, ctx)
    expect(text(session)).toContain('没能主动通知主人')
    expect(text(session)).toContain('已冻结 66.00 金币')
    expect((await player('slave1')).data.offers).toHaveLength(1)
  })

  it('强制购买：按实时身价倍数成交，清掉求购并退款，和购买共用冷却', async () => {
    await setupTrade()
    await give('slave2', 0, '奴隶2', { master: 'seller' })
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    const [forced, rows] = await run('强制购买', '', { id: 'buyer2', name: '买家2', at: [{ id: 'slave1', name: '奴隶' }] })
    expect(text(forced)).toContain('强制买下了奴隶！花费了200.00金币（手续费20.00进群奖池），还剩780.00金币')
    expect((await player('slave1')).master).toBe('buyer2')
    expect((await player('seller')).currency).toBe(1200)
    expect((await player('buyer')).currency).toBe(1000)
    expect((await player('buyer')).data.escrow).toBeUndefined()
    expect((await player('slave1')).data.offers).toBeUndefined()
    expect(await fund()).toBe(20)
    expect(rows).toBe(5) // 买家2、奴隶、卖家、被退款的买家、奖池

    expect(text(await cmd('强制购买', '', { id: 'buyer2', name: '买家2', at: [{ id: 'slave1' }] }))).toContain('你已经是他的主人了')
    expect(text(await cmd('强制购买', '', { id: 'buyer2', name: '买家2', at: [{ id: 'slave2' }] }))).toContain('购买冷却中')
  })

  it('强制购买会清掉正在进行的拍卖', async () => {
    await setupTrade()
    await cmd('拍卖奴隶', '1 150', { id: 'seller', name: '卖家' })
    expect(text(await cmd('拍卖列表', '', { id: 'buyer' }))).toContain('挂价 150.00 金币')
    expect(text(await cmd('强制购买', '', { id: 'buyer', at: [{ id: 'slave1', name: '奴隶' }] }))).toContain('强制买下了奴隶')
    expect(text(await cmd('拍卖列表', '', { id: 'buyer' }))).toBe('现在没有在售的拍卖。发 /拍卖奴隶 序号 价格 挂一个吧')
  })

  it('拍卖中的奴隶不能放生；放生返还实时身价的一半', async () => {
    await setupTrade()
    await cmd('拍卖奴隶', '1 150', { id: 'seller', name: '卖家' })
    expect(text(await cmd('放生奴隶', '1', { id: 'seller' }))).toContain('正在拍卖')
    await cmd('取消拍卖', '1', { id: 'seller' })
    expect(text(await cmd('放生奴隶', '1', { id: 'seller' }))).toBe('成功放生了奴隶，按实时身价的 50% 返还了你 50.00 金币')
    expect((await player('seller')).currency).toBe(1050)
    expect((await player('slave1')).master).toBe('')
  })

  it('放生会退回待处理求购的冻结', async () => {
    await setupTrade()
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect((await player('buyer')).currency).toBe(934)
    expect(text(await cmd('放生奴隶', '1', { id: 'seller' }))).toBe('成功放生了奴隶，按实时身价的 50% 返还了你 50.00 金币')
    expect((await player('buyer')).currency).toBe(1000)
    expect((await player('buyer')).data.escrow).toBeUndefined()
    expect((await player('slave1')).master).toBe('')
    expect((await player('slave1')).data.offers).toBeUndefined()
  })

  it('买家自己挂着求购时强制买下同一奴隶：钱照扣，不能白拿', async () => {
    await setupTrade()
    config.purchase_cooldown = 0
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect((await player('buyer')).currency).toBe(934)
    expect((await player('buyer')).data.escrow).toBeDefined()

    const [forced, rows] = await run('强制购买', '', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect(text(forced)).toContain('强制买下了奴隶！花费了200.00金币（手续费20.00进群奖池），还剩780.00金币')
    expect((await player('buyer')).currency).toBe(780)
    expect((await player('buyer')).data.escrow).toBeUndefined()
    expect((await player('seller')).currency).toBe(1200)
    expect(await player('slave1')).toMatchObject({ master: 'buyer', currency: 20, value: 95 })
    expect((await player('slave1')).data.offers).toBeUndefined()
    expect(await fund()).toBe(20)
    expect(rows).toBe(4)
  })

  it('求购等待期间买家跌进贫困线：主人不能接受，冻结还在', async () => {
    config.poverty_count = 1
    config.master_value_penalty = 8
    await give('seller', 1000, '卖家')
    await give('slave1', 0, '奴隶', { master: 'seller', value: 120 })
    await give('buyer', 1000, '买家')
    await give('low', 0, '低保', { value: 95 })
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect((await player('buyer')).currency).toBe(934)

    // 5 分钟内买家被买成奴隶，实时身价 100→92，低于 95 的贫困线门槛
    await give('buyer', 934, '买家', { master: 'seller' })
    const card = keyboardReply(await cmd('购买请求', '', { id: 'seller', name: '卖家' }))
    const acceptData = card.buttons[0]![0]!.action.data!
    expect(text((await press(acceptData, { id: 'seller', buttonId: 'slave_trade_1' })).session)).toContain('买家现在在贫困线')
    expect((await player('buyer')).currency).toBe(934)
    expect((await player('buyer')).data.escrow).toBeDefined()
    expect((await player('slave1')).master).toBe('seller')
    expect((await player('seller')).currency).toBe(1000)
    expect(await fund()).toBe(0)
  })

  it('自己有一笔冻结中的求购时不能赎身', async () => {
    await give('master', 1000, '主人')
    await give('seller', 1000, '卖家')
    await give('buyer', 1000, '买家', { master: 'master' })
    await give('slave1', 0, '奴隶', { master: 'seller' })
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect((await player('buyer')).data.escrow).toBeDefined()
    expect(text(await cmd('赎身', '', { id: 'buyer', name: '买家' }))).toContain('冻结中的求购')
    expect((await player('buyer')).master).toBe('master')
  })

  it('求购冻结不算花掉：实时身价按冻结前的余额算', async () => {
    config.balance_value_slope = 0.02
    await give('seller', 1000, '卖家')
    await give('slave1', 0, '奴隶', { master: 'seller' })
    await give('buyer', 500, '买家')
    expect(text(await cmd('银行信息', '', { id: 'buyer' }))).toContain('当前身价：100金币')
    await cmd('请求购买', '60', { id: 'buyer', name: '买家', at: [{ id: 'slave1', name: '奴隶' }] })
    expect((await player('buyer')).currency).toBe(434)
    // 冻结的 66 还是买家的钱，实时身价不该掉到 98.68
    expect(text(await cmd('银行信息', '', { id: 'buyer' }))).toContain('当前身价：100金币')
  })

  it('拍卖 / 求购 / 强买 / 放生的数值都跟着面板配置走', async () => {
    config.auction_min_ratio = 0.3
    config.auction_max_ratio = 1.5
    config.request_min_ratio = 0.4
    config.force_buy_ratio = 3
    config.release_refund_rate = 0.4
    await setupTrade()
    await give('slave2', 0, '奴隶2', { master: 'seller' })

    expect(text(await cmd('拍卖奴隶', '1 151', { id: 'seller', name: '卖家' }))).toContain('挂价要在 30~150 金币之间')
    expect(text(await cmd('请求购买', '39', { id: 'buyer', at: [{ id: 'slave1' }] }))).toContain('出价太低了：至少 40 金币')
    expect(text(await cmd('放生奴隶', '', { id: 'seller', at: [{ id: 'slave2' }] }))).toContain('按实时身价的 40% 返还了你 40.00 金币')
    expect(text(await cmd('强制购买', '', { id: 'buyer', at: [{ id: 'slave1' }] }))).toContain('花费了300.00金币')
  })
})

describe('赎身', () => {
  beforeEach(() => {
    // 专测赎身冷却和固定价分账；不让实时调整或自动跑路影响准备步骤。
    config.balance_value_slope = 0
    config.master_value_penalty = 0
    config.direct_slave_value_bonus = 0
    config.poverty_count = 0
  })

  it('赎身：1.5 倍身价，主人得 1 倍身价，差额进群奖池，自己身价 ×1.2', async () => {
    await give('alice', 1000)
    await give('bob', 0, '鲍勃')
    await cmd('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] }) // bob 身价 95，alice 剩 890，奖池 10
    await give('bob', 1000, '鲍勃')
    const [s, rows] = await run('赎身', '', { id: 'bob', name: '鲍勃' })
    expect(s.replies).toHaveLength(1) // 不再另收一笔税
    expect(text(s)).toContain('成功以142.5金币买回了自己！\n现在你的身价是114金币（基础身价）')
    // 付的钱拆成两笔说清楚：主人得 1 倍身价，剩下的进群奖池
    expect(text(s)).toContain('你支付的142.5金币中，95金币归爱丽丝（现在拥有985金币），47.5金币进了群奖池')
    expect(text(s)).toContain('你现在拥有857.5金币')
    expect(await player('bob')).toMatchObject({ master: '', currency: 1000 - 142.5, value: 114 })
    expect((await player('alice')).currency).toBe(890 + 95)
    expect(await fund()).toBe(10 + 47.5)
    expect(rows).toBe(3) // 自己、主人、奖池
  })

  it('赎身冷却一天、每周 3 次，次数按自然周清零', async () => {
    await give('alice', 100000)
    await give('bob', 100000, '鲍勃')
    const buy = () => cmd('购买奴隶', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    const redeem = () => cmd('赎身', '', { id: 'bob', name: '鲍勃' })
    await buy()
    expect(text(await redeem())).toContain('成功以142.5金币买回了自己')

    vi.setSystemTime(WED + 2 * HOUR)
    expect(text(await buy())).toContain('成功购买')
    expect(text(await redeem())).toBe('赎身冷却中，剩余时间：22小时0分钟')

    // 同一个自然周里（周四到周六）再赎两次：每次都是先赎身、再被买回去；第 4 次被拦下
    for (let i = 1; i <= 3; i++) {
      vi.setSystemTime(WED + i * 25 * HOUR)
      if (i < 3) {
        expect(text(await redeem())).toContain('成功以')
        expect(text(await buy())).toContain('成功购买')
      }
    }
    expect(text(await redeem())).toBe('本周赎身次数已达上限，请下周再试')

    // 下周一次数清零（跨周同时换期，要重新被买：被买后身价 95）
    vi.setSystemTime(MONDAY)
    await give('alice', 100000)
    await buy()
    await give('bob', 100000, '鲍勃')
    expect(text(await redeem())).toContain('成功以142.5金币买回了自己')
  })

  it('没有主人时不需要赎身', async () => {
    const [s, rows] = await run('赎身')
    expect(text(s)).toBe('你还没有主人，不需要赎身')
    expect(rows).toBe(0)
  })
})

describe('贫困线', () => {
  it('实时身价 110 也可能垫底：不能购买奴隶，不写库', async () => {
    config.poverty_count = 1
    await give('bob', 1000, '鲍勃') // 110：高于初始实时身价，但仍低于凯罗尔的 120
    await give('carol', 1500, '卡罗尔')
    const [s, rows] = await run('购买奴隶', '', { id: 'bob', name: '鲍勃', at: [{ id: 'carol', name: '卡罗尔' }] })
    expect(text(s)).toContain('不能购买奴隶')
    expect(rows).toBe(0)
    expect((await player('carol')).master).toBe('')
    expect(await fund()).toBe(0)
  })

  it('转账可在下一条命令前救出垫底的主人：90 豁免，到账后名下的人不会跑路', async () => {
    config.poverty_count = 1
    await give('alice', 1000, '爱丽丝') // 113，初始垫底
    await give('bob', 1250, '鲍勃') // 115
    await give('donor', 3000, '转账人') // 120，转出后仍为 120
    await give('s1', 0, '一号', { value: 108, master: 'alice', data: { boughtAt: 1 } }) // 108 −10 −8 = 90，豁免
    const spectator = { id: 'spectator' }
    const before = await marketEntries(spectator) // 用旁观者查询，不触发爱丽丝的跑路判定。
    expect(before.find((line) => /^\d+\. 爱丽丝\s/.test(line))).toContain('💰113 (+13) ⚠贫困')
    expect(before.find((line) => line.includes('一号'))).toMatch(/💰90 \(-18\)\s+👑爱丽丝$/)
    expect(raw('s1')?.master).toBe('alice')

    expect(text(await cmd('转账', '500', { id: 'donor', name: '转账人', at: [{ id: 'alice', name: '爱丽丝' }] }))).toContain('成功转账500金币给爱丽丝')
    const [owned, rows] = await run('我的奴隶')
    expect(text(owned)).toContain('拥有奴隶数量: 1')
    expect(text(owned)).toContain('当前身价: 123')
    expect(text(owned)).not.toMatch(/垫底|跑路/)
    expect(rows).toBe(0)
    expect(raw('s1')?.master).toBe('alice')
    expect((await marketEntries()).find((line) => line.includes('鲍勃'))).toContain('💰115 (+15) ⚠贫困')
  })

  it('贫困的人名下奴隶在下一条命令时跑路：消息在最前面，奴隶变成自由身，只写奴隶那几行', async () => {
    await give('bob', 1000, '鲍勃', { value: 95 })
    await give('s1', 0, '一号', { master: 'bob', data: { boughtAt: 1 } })
    await give('s2', 0, '二号', { master: 'bob', data: { boughtAt: 2 } })
    const [s, rows] = await run('我的奴隶', '', { id: 'bob', name: '鲍勃' })
    expect(s.replies).toHaveLength(2)
    expect(s.replies[0]).toBe('你的身价在本群垫底（贫困线）：不能购买奴隶，一号、二号跑路了')
    // 跑到「我的奴隶」时奴隶已经被外壳放跑了：警告只说不能购买，不再说「名下的奴隶会跑路」
    expect(text(s).split('\n')).toContain('⚠ 你的身价在本群垫底（贫困线）：不能购买奴隶')
    expect(text(s)).not.toContain('名下的奴隶会跑路')
    expect(text(s)).toContain('拥有奴隶数量: 0')
    for (const id of ['s1', 's2']) {
      expect(await player(id)).toMatchObject({ master: '' })
      expect((await player(id)).data).not.toHaveProperty('boughtAt')
    }
    expect(rows).toBe(2) // 只有跑路的两个奴隶；奴隶主自己那行不用动

    // 清过了就不再有跑路的消息，也不再写
    const [again, more] = await run('我的奴隶', '', { id: 'bob', name: '鲍勃' })
    expect(again.replies).toHaveLength(1)
    expect(more).toBe(0)
  })

  it('主人在贫困线里的奴隶发命令时被放出来', async () => {
    await give('bob', 1000, '鲍勃', { value: 95 })
    await give('s1', 0, '一号', { master: 'bob', data: { boughtAt: 1 } })
    const [s, rows] = await run('赎身', '', { id: 's1', name: '一号' })
    expect(s.replies).toEqual(['你的主人鲍勃身价在本群垫底，你趁机跑路了，现在是自由身', '你还没有主人，不需要赎身'])
    expect(rows).toBe(1)
    expect((await player('s1')).data).not.toHaveProperty('boughtAt')

    const [again, more] = await run('赎身', '', { id: 's1', name: '一号' })
    expect(again.replies).toEqual(['你还没有主人，不需要赎身'])
    expect(more).toBe(0)
  })

  it.each(['读贫困榜', '提交赎身'] as const)('主人在%s前失去一名直属并入线，赎身改为免费跑路', async (when) => {
    config.poverty_count = 1
    config.balance_value_slope = 0
    await give('alice', 500, '爱丽丝', { value: 94 }) // 两名直属时 100，恰好免评。
    await give('bob', 500, '鲍勃', { value: 130, master: 'alice', data: { boughtAt: 1 } })
    await give('carol', 500, '卡罗尔', { value: 120, master: 'alice' })
    const realAll = db.all.bind(db)
    const realRun = db.run.bind(db)
    let changed = false
    const interleave = () => {
      if (changed) return
      changed = true
      db.sqlite.prepare("UPDATE p_slavemarket_players SET master = '', ver = ver + 1 WHERE group_id = ? AND user_id = ?").run(G, 'carol')
    }
    db.all = async <T>(sql: string, ...params: unknown[]) => {
      if (when === '读贫困榜' && sql.includes('FROM {players} WHERE group_id = ? AND season = ?;')) interleave()
      return realAll<T>(sql, ...params)
    }
    db.run = async (sql, ...params) => {
      if (when === '提交赎身' && sql.includes('INSERT INTO {players}')) interleave()
      return realRun(sql, ...params)
    }

    const [s, rows] = await run('赎身', '', { id: 'bob', name: '鲍勃' })
    expect(changed).toBe(true)
    expect(s.replies).toEqual(['你的主人爱丽丝身价在本群垫底，你趁机跑路了，现在是自由身', '你还没有主人，不需要赎身'])
    expect(raw('bob')).toMatchObject({ currency: 500, value: 130, master: '' })
    expect((await player('bob')).data).not.toHaveProperty('buyBackAt')
    expect(await fund()).toBe(0)
    expect(rows).toBe(1)
  })

  it('主人在跑路提交前收到金币，重算排名后保留关系并释放新垫底玩家名下的人', async () => {
    config.poverty_count = 1
    await give('bob', 500, '鲍勃') // 103，原先垫底
    await give('alice', 1000, '爱丽丝', { value: 105, master: 'bob', data: { boughtAt: 1 } }) // 110
    await give('s1', 0, '一号', { value: 108, master: 'alice', data: { boughtAt: 2 } }) // 90，豁免

    const realRun = db.run.bind(db)
    let arrived = false
    db.run = async (sql, ...params) => {
      if (!arrived && sql.includes('INSERT INTO {players}')) {
        arrived = true
        db.sqlite.prepare('UPDATE p_slavemarket_players SET currency = 1500, ver = ver + 1 WHERE group_id = ? AND user_id = ?').run(G, 'bob')
      }
      return realRun(sql, ...params)
    }

    const [s, rows] = await run('我的奴隶')
    expect(arrived).toBe(true)
    expect(s.replies[0]).toBe('你的身价在本群垫底（贫困线）：不能购买奴隶，一号跑路了')
    expect(text(s)).toContain('主人: 鲍勃')
    expect(raw('alice')?.master).toBe('bob')
    expect(raw('s1')?.master).toBe('')
    expect(rows).toBe(1)
  })

  it('自己在名下玩家跑路提交前收到金币，不会按旧排名解绑', async () => {
    config.poverty_count = 1
    await give('alice', 500, '爱丽丝') // 103，原先垫底
    await give('bob', 1000, '鲍勃') // 110
    await give('s1', 0, '一号', { value: 108, master: 'alice', data: { boughtAt: 1 } }) // 90，豁免

    const realRun = db.run.bind(db)
    let arrived = false
    db.run = async (sql, ...params) => {
      if (!arrived && sql.includes('INSERT INTO {players}')) {
        arrived = true
        db.sqlite.prepare('UPDATE p_slavemarket_players SET currency = 1500, ver = ver + 1 WHERE group_id = ? AND user_id = ?').run(G, 'alice')
      }
      return realRun(sql, ...params)
    }

    const [s, rows] = await run('我的奴隶')
    expect(arrived).toBe(true)
    expect(text(s)).not.toMatch(/垫底|跑路/)
    expect(text(s)).toContain('拥有奴隶数量: 1')
    expect(raw('s1')?.master).toBe('alice')
    expect(rows).toBe(0)
  })

  it.each([
    { actor: { id: 'alice', name: '爱丽丝' }, count: 2, master: '无', quote: 96 },
    { actor: { id: 'child', name: '一号' }, count: 0, master: '爱丽丝', quote: 122 },
  ])('$actor.name 发指令时，主人只多一条直属关系就不再垫底，不沿用旧排名解绑', async ({ actor, count, master, quote }) => {
    await give('alice', 500, '爱丽丝', { value: 90 }) // 原报价 93（倒数第三）；新增一名直属后 96，超过鲍勃的 95。
    await give('bob', 500, '鲍勃', { value: 95 })
    for (const id of ['low1', 'low2']) await give(id, 0, id, { value: 75 })
    await give('child', 500, '一号', { value: 130, master: 'alice', data: { boughtAt: 1 } })
    await give('incoming', 500, '二号', { value: 135 })
    const before = raw('alice')
    const realRun = db.run.bind(db)
    let arrived = false
    db.run = async (sql, ...params) => {
      if (!arrived && sql.includes('INSERT INTO {players}')) {
        arrived = true
        db.sqlite.prepare("UPDATE p_slavemarket_players SET master = 'alice', ver = ver + 1 WHERE group_id = ? AND user_id = ?")
          .run(G, 'incoming')
      }
      return realRun(sql, ...params)
    }

    const [s, rows] = await run('我的奴隶', '', actor)
    expect(arrived).toBe(true)
    expect(s.replies).toHaveLength(1)
    expect(text(s)).not.toMatch(/垫底|跑路/)
    expect(text(s)).toContain(`当前身价: ${quote}\n拥有奴隶数量: ${count}\n主人: ${master}`)
    expect(raw('alice')).toEqual(before)
    expect(raw('child')?.master).toBe('alice')
    expect(raw('incoming')?.master).toBe('alice')
    expect(rows).toBe(0)
  })

  it.each([
    { situation: '全部解绑', change: '' },
    { situation: '下一批提交前最后一名易主', change: 'reassign' },
    { situation: '下一批提交前最后一名只改版本', change: 'version' },
  ])('贫困主人有 12 名直属群友（$situation）：只报告本次实际跑路的人', async ({ change }) => {
    config.poverty_count = 1
    await give('alice', 500, '爱丽丝', { value: 87 }) // 先以 99 入线；解绑 11 人后降为 90，仍应处理完本轮。
    await give('bob', 500, '鲍勃', { value: 101 })
    // 带主人版本与直属人数校验时，一批最多能写 11 行；第 12 名必须跨批重读人数。
    const children = Array.from({ length: 12 }, (_, i) => ({ id: `s${i + 1}`, name: `群友${i + 1}` }))
    for (const [i, child] of children.entries()) {
      await give(child.id, 500, child.name, { value: 130, master: 'alice', data: { boughtAt: i + 1 } })
    }
    const last = children.at(-1)!
    const realRun = db.run.bind(db)
    const before = db.rowsWritten
    let changed = false
    db.run = async (sql, ...params) => {
      if (change && !changed && db.rowsWritten > before && sql.includes('INSERT INTO {players}')) {
        changed = true
        db.sqlite.prepare('UPDATE p_slavemarket_players SET master = ?, ver = ver + 1 WHERE group_id = ? AND user_id = ?')
          .run(change === 'reassign' ? 'bob' : 'alice', G, last.id)
      }
      return realRun(sql, ...params)
    }

    const [s, rows] = await run('我的奴隶')
    const escaped = change === 'reassign' ? children.slice(0, -1) : children
    expect(changed).toBe(Boolean(change))
    expect(s.replies).toHaveLength(2)
    expect(s.replies[0]).toBe(`你的身价在本群垫底（贫困线）：不能购买奴隶，${escaped.map((child) => child.name).join('、')}跑路了`)
    expect(s.replies[1]).toContain('拥有奴隶数量: 0')
    expect(rows).toBe(escaped.length)
    expect(raw('alice')?.ver).toBe(1)
    for (const child of escaped) {
      expect(raw(child.id)).toMatchObject({ master: '', ver: change === 'version' && child === last ? 3 : 2 })
      expect((await player(child.id)).data).not.toHaveProperty('boughtAt')
    }
    if (change === 'reassign') expect(raw(last.id)).toMatchObject({ master: 'bob', ver: 2 })
    const [again, more] = await run('我的奴隶')
    expect(again.replies).toHaveLength(1)
    expect(more).toBe(0)
  })

  it('当期玩家都恰好是初始实时身价 90 时没有贫困线，查看类命令零写入', async () => {
    await give('alice', 0, '爱丽丝', { value: 94 }) // 94 −10 +6 = 90
    await give('s1', 0, '一号', { value: 108, master: 'alice', data: { boughtAt: 1 } })
    await give('s2', 0, '二号', { value: 108, master: 'alice', data: { boughtAt: 2 } })
    await give('bob', 0, '鲍勃')
    await give('carol', 0, '卡罗尔')
    const written = db.rowsWritten
    for (const c of ['我的奴隶', '奴隶市场', '银行信息', '奴隶身价排行榜']) await cmd(c)
    expect(db.rowsWritten).toBe(written)
    expect(await marketEntries()).toHaveLength(5)
    for (const line of await marketEntries()) expect(line).not.toContain('贫困')
    expect(text(await cmd('我的奴隶'))).not.toContain('垫底')
    expect((await player('s1')).master).toBe('alice')
    expect((await player('s2')).master).toBe('alice')
  })

  it('poverty_count = 0 关闭贫困线', async () => {
    config = { ...defaultConfig, poverty_count: 0 }
    await give('bob', 1000, '鲍勃', { value: 50 })
    await give('s1', 0, '一号', { master: 'bob', data: { boughtAt: 1 } })
    await give('carol', 0, '卡罗尔')
    const [s, rows] = await run('购买奴隶', '', { id: 'bob', name: '鲍勃', at: [{ id: 'carol', name: '卡罗尔' }] })
    expect(text(s)).toContain('成功购买了卡罗尔')
    expect(rows).toBe(3)
    expect(s.replies).toHaveLength(1)
    expect((await player('s1')).master).toBe('bob')
    for (const line of await marketEntries()) expect(line).not.toContain('贫困')
    expect(text(await cmd('我的奴隶', '', { id: 'bob', name: '鲍勃' }))).not.toContain('垫底')
    expect(await poorScans('银行信息', { id: 'bob', name: '鲍勃' })).toBe(0)
  })

  it('读闸门：自己和主人都是默认实时身价时不扫，有入线可能才扫', async () => {
    await give('alice', 0, '爱丽丝', { value: 97 }) // 97 −10 +3 = 90，自由身但有直属
    await give('bob', 0, '鲍勃', { value: 108, master: 'alice' }) // 108 −10 −8 = 90，自己和主人都豁免
    await give('dave', 1000, '戴夫') // 113，也可能入线
    await give('carol', 0, '卡罗尔', { value: 100, master: 'dave' }) // 自己是 82；跑路后回到免评的 90
    for (const id of ['higher1', 'higher2', 'higher3']) await give(id, 500, id, { value: 150 })

    // 恰为默认实时身价就豁免，无须扫全群，也没有写入。
    const written = db.rowsWritten
    expect(await poorScans('银行信息')).toBe(0)
    expect(await poorScans('银行信息', { id: 'bob', name: '鲍勃' })).toBe(0)
    expect(await poorScans('我的奴隶')).toBe(0)
    expect(db.rowsWritten).toBe(written)

    // 主人可能贫困：扫一次全群，确认主人确实在贫困线里，顺手把自己放出来
    expect(await poorScans('银行信息', { id: 'carol', name: '卡罗尔' })).toBe(1)
    expect((await player('carol')).master).toBe('')
    // 自己可能贫困：扫一次（同一条命令里只扫一次）；没有奴隶，什么都不用写
    const again = db.rowsWritten
    expect(await poorScans('银行信息', { id: 'dave', name: '戴夫' })).toBe(1)
    expect(await poorScans('我的奴隶', { id: 'dave', name: '戴夫' })).toBe(1)
    expect(db.rowsWritten).toBe(again)
    // 被放出来的卡罗尔成了自由身、身价不低：又不扫了
    expect(await poorScans('银行信息', { id: 'carol', name: '卡罗尔' })).toBe(0)
  })

  it('帮助：贫困线关着时「抢劫」规则还在、「贫困线」条目没有；数字只从配置来', async () => {
    const on = text(await cmd('奴隶帮助'))
    expect(on).toMatch(/^贫困线：/m)
    expect(on).toMatch(/^抢劫：/m)
    config = { ...defaultConfig, poverty_count: 0 }
    const off = text(await cmd('奴隶帮助'))
    expect(off).not.toMatch(/^贫困线：/m)
    expect(off).toMatch(/^抢劫：/m)

    // 指令列表里不写死数字：面板一改，规则说明跟着变
    config = { ...defaultConfig, buyback_premium_rate: 0.8, buyback_value_bonus: 0.3, rob_master_loot_multi: 0.6 }
    const tuned = text(await cmd('奴隶帮助'))
    expect(tuned).toContain('1.8 倍实时身价买回自己，基础身价 +30%')
    expect(tuned).toContain('赃款 ×0.6')
    expect(tuned).not.toContain('1.5 倍')
    expect(tuned).not.toContain('减半')
    expect(tuned).not.toMatch(/身价提升 ?20%/)
  })
})

describe('抢劫', () => {
  it('不 @ 时随机挑别人，不会抽到自己；赃款按对方的防盗率打折；抢到了自己也掉身价', async () => {
    await give('alice', 0)
    await give('bob', 300)
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const [s, rows] = await run('抢劫')
    // min(300 × 20% × (1 − 10%), 200)；身价 100 掉 5%
    expect(text(s)).toBe('抢劫成功！你从bob那里抢到了54金币\n下手时被人认了出来，你的身价下降5，现在为95金币')
    expect((await player('alice')).currency).toBe(54)
    expect((await player('alice')).value).toBe(95)
    expect((await player('bob')).currency).toBe(246)
    expect((await player('bob')).value).toBe(100) // 被抢的人不掉身价
    expect(rows).toBe(2)
  })

  it('可以 @ 自己的主人，赃款减半；随机目标仍然排除主人', async () => {
    // 直接准备主仆关系，抢劫的分账与随机选人不依赖买卖或贫困线。
    config.poverty_count = 0
    await give('alice', 300, '爱丽丝')
    await give('bob', 100, '鲍勃', { master: 'alice', value: 95 })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    // 群里只有主人和自己：不 @ 挑不到人
    expect(text(await cmd('抢劫', '', { id: 'bob', name: '鲍勃' }))).toBe('现在还没有可以抢劫的人')
    const [s, rows] = await run('抢劫', '', { id: 'bob', name: '鲍勃', at: [{ id: 'alice', name: '爱丽丝' }] })
    // 54 × 0.5；鲍勃被买过一次身价是 95，再掉 floor(95 × 5%) = 4
    expect(text(s)).toBe('你居然对自己的主人下手！\n抢劫成功！你从爱丽丝那里抢到了27金币\n下手时被人认了出来，你的身价下降4，现在为91金币')
    expect((await player('bob')).value).toBe(91)
    expect((await player('bob')).currency).toBe(100 + 27)
    expect((await player('alice')).currency).toBe(300 - 27)
    expect(rows).toBe(2)
  })

  it('失败罚金进群奖池：余额的 10%，最多 50；冷却 10 分钟', async () => {
    await give('alice', 300)
    await give('bob', 0, '鲍勃')
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const [s, rows] = await run('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toBe('抢劫失败！你被罚了30金币（进群奖池）')
    expect((await player('alice')).currency).toBe(270)
    expect((await player('bob')).currency).toBe(0)
    expect(await fund()).toBe(30)
    expect(rows).toBe(2) // 自己、奖池；被抢的人没动

    expect(text(await cmd('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] }))).toContain('抢劫冷却中')
    await give('alice', 1000)
    vi.setSystemTime(WED + 10 * 60 * 1000)
    expect(text(await cmd('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] }))).toBe('抢劫失败！你被罚了50金币（进群奖池）')
    expect(await fund()).toBe(80)
  })

  it('抢成功但对方一分钱没有：赃款是 0，不写对方那一行', async () => {
    await give('alice', 0)
    await give('bob', 0, '鲍勃')
    const before = raw('bob')
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const [s, rows] = await run('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toBe('抢劫成功！你从鲍勃那里抢到了0金币\n下手时被人认了出来，你的身价下降5，现在为95金币')
    expect(rows).toBe(1) // 只有自己那一行（记冷却）
    expect(raw('bob')).toEqual(before)
    expect(await fund()).toBe(0)
  })

  it('对方信用等级高，被抢走的少：防盗率最多 80%', async () => {
    await held('bob', 300, WED, { level: 9 }, '鲍勃')
    await give('alice', 0)
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const s = await cmd('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toContain('抢到了12金币') // 300 × 20% × (1 − 80%)
  })

  it('失败罚金不足 1 金币时改扣身价，不动对方也不进奖池', async () => {
    await give('alice', 0, '爱丽丝')
    await give('bob', 300, '鲍勃')
    const before = raw('bob')
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const [s, rows] = await run('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toBe('抢劫失败！本次罚金不足 1 金币，只能拿身价抵：下降5，现在为95金币')
    expect((await player('alice')).currency).toBe(0)
    expect((await player('alice')).value).toBe(95)
    expect(raw('bob')).toEqual(before)
    expect(await fund()).toBe(0)
    expect(rows).toBe(1)

    // 余额有 5 金币，但按 10% 算出的罚金只有 0.5 金币
    await give('alice', 5)
    vi.setSystemTime(WED + 10 * 60 * 1000)
    const again = await run('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(again[0])).toBe('抢劫失败！本次罚金不足 1 金币，只能拿身价抵：下降4，现在为91金币')
    expect((await player('alice')).currency).toBe(5)
    expect(await fund()).toBe(0)
  })

  it.each([
    { min_value: 99, value: 99.2, after: 99, loss: '下降0.2，现在为99金币' },
    { min_value: 100, value: 100, after: 100, loss: '' },
    { min_value: 101, value: 100, after: 100, loss: '' },
  ])('身价 $value、下限 $min_value：成功和失败都按实扣报告，不会加价', async ({ min_value, value, after, loss }) => {
    config = { ...defaultConfig, min_value }
    if (value !== config.reset_base_value) {
      await give('alice', 0, '爱丽丝', { value })
      await give('carol', 0, '卡罗尔', { value })
    }
    await give('bob', 300, '鲍勃')
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const success = await cmd('抢劫', '', { id: 'alice', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(success)).toBe(`抢劫成功！你从鲍勃那里抢到了54金币${loss ? `\n下手时被人认了出来，你的身价${loss}` : ''}`)
    expect((await player('alice')).value).toBe(after)

    random.mockReturnValue(0.99)
    const failure = await cmd('抢劫', '', { id: 'carol', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(failure)).toBe(`抢劫失败！本次罚金不足 1 金币，${loss ? `只能拿身价抵：${loss}` : '身价不变'}`)
    expect((await player('carol')).value).toBe(after)
  })

  it('成功但掉不动身价时不提身价；两个扣减比例配成 0 都不扣', async () => {
    await give('alice', 0, '爱丽丝', { value: 11 })
    await give('bob', 300, '鲍勃')
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const s = await run('抢劫', '', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    // floor(11 × 5%) = 0：掉不动
    expect(text(s[0])).toBe('抢劫成功！你从鲍勃那里抢到了54金币')
    expect((await player('alice')).value).toBe(11)

    config = { ...defaultConfig, rob_success_value_loss: 0, rob_fail_value_loss: 0 }
    const success = await cmd('抢劫', '', { id: 'carol', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(success)).not.toContain('身价')
    expect((await player('carol')).value).toBe(100)

    random.mockReturnValue(0.99)
    const failure = await cmd('抢劫', '', { id: 'dave', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(failure)).toBe('抢劫失败！本次罚金不足 1 金币，身价不变')
    expect((await player('dave')).value).toBe(100)
  })
})

describe('群奖池', () => {
  it('转账：一条语句写两个人，手续费进群奖池', async () => {
    await give('alice', 1000)
    const [s, rows] = await run('转账', '200', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(s)).toContain('成功转账200金币给鲍勃\n手续费：20金币（进群奖池）\n剩余余额：780金币')
    expect((await player('bob')).currency).toBe(200)
    expect(await fund()).toBe(20)
    expect(rows).toBe(3) // 两个人、奖池
    // 两个查看命令都能看到奖池金额
    expect(text(await cmd('银行信息'))).toContain('群奖池：当前20金币')
    expect(text(await cmd('奴隶重置状态'))).toContain('🎁 群奖池: 当前20金币，换期时按身价榜前三发放')
  })

  it('奖池入账失败不抛给用户：玩家的钱照常写、照常回成功，只记一条 warn', async () => {
    await give('alice', 1000)
    await give('bob', 0, '鲍勃')
    // 只有往奖池里写的那一条语句失败
    const realRun = db.run.bind(db)
    db.run = async (sql, ...params) => {
      if (sql.includes('INSERT INTO {pools}')) throw new Error('D1_ERROR: network')
      return realRun(sql, ...params)
    }
    const written = db.rowsWritten
    const { session, warn } = await cmdWithLogger('转账', '200', { id: 'alice', name: '爱丽丝', at: [{ id: 'bob', name: '鲍勃' }] })
    expect(text(session)).toContain('成功转账200金币给鲍勃')
    expect(text(session)).not.toContain('处理请求时出错')
    expect(db.rowsWritten - written).toBe(2) // 两个玩家那一行照常写
    expect((await player('alice')).currency).toBe(780)
    expect((await player('bob')).currency).toBe(200)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('奖池入账失败')
    expect(warn.mock.calls[0]![1]).toMatchObject({ tax: 20 })
    // 这一笔税就是少记了，不会从玩家身上再扣一遍
    expect(await fund()).toBe(0)
  })

  /** 上一期：三个人有身价，奖池里有 1000；之后跨到下一周 */
  async function richPool() {
    await give('alice', 1000, '爱丽丝', { value: 500 })
    await give('bob', 1000, '鲍勃', { value: 300 })
    await give('carol', 1000, '卡罗尔', { value: 200 })
    await give('dave', 1000, '戴夫')
    await addFund(db, G, 1000)
    vi.setSystemTime(WED + 7 * DAY)
  }

  it('换期时按身价榜前三 50 / 30 / 20 发放：奖池扣光、名单随榜落库，回顾里列出获奖者', async () => {
    await richPool()
    const [s, rows] = await run('银行信息', '', { id: 'dave', name: '戴夫' })
    expect(rows).toBe(2) // 群那一行（期号 + 榜 + 奖金名单）、奖池那一行；玩家行一行不动
    expect(s.replies[0]).toContain('上周群奖池结算（共1000金币）')
    expect(s.replies[0]).toMatch(/🥇 爱丽丝 - 500💰\n🥈 鲍勃 - 300💰\n🥉 卡罗尔 - 200💰/)
    expect(s.replies[0]).toContain('获奖者发 /领取利息 领取奖金')
    expect(await fund()).toBe(0)
    expect(await lastPrize()).toEqual({
      season: 1,
      total: 1000,
      winners: [
        { id: 'alice', name: '爱丽丝', amount: 500, rank: 1 },
        { id: 'bob', name: '鲍勃', amount: 300, rank: 2 },
        { id: 'carol', name: '卡罗尔', amount: 200, rank: 3 },
      ],
    })
    // 上周排行榜里也有这一段
    expect(text(await cmd('上周排行榜'))).toMatch(/上周群奖池（共1000金币）[\s\S]*爱丽丝 - 500💰/)
  })

  it('只靠余额抬价也能进入身价榜前三：周奖按冻结榜发放，不能重复领', async () => {
    await give('alice', 500, '爱丽丝', { value: 130 })
    await give('bob', 500, '鲍勃', { value: 125 })
    await give('carol', 500, '卡罗尔', { value: 115 })
    await give('dave', 1500, '戴夫') // 从未买卖，基础身价仍为 100；按旧口径只排第四。
    await addFund(db, G, 1000)
    const ranks = /🥇 爱丽丝 - 130💎\n🥈 鲍勃 - 125💎\n🥉 戴夫 - 120💎\n4\. 卡罗尔 - 115💎/
    expect(text(await cmd('奴隶身价排行榜'))).toMatch(ranks)

    vi.setSystemTime(MONDAY)
    const dave = { id: 'dave', name: '戴夫' }
    const bank = await cmd('银行信息', '', dave)
    expect(bank.replies[0]).toMatch(ranks)
    expect(bank.replies[0]).toContain('🥉 戴夫 - 200💰')
    expect(bank.replies[1]).toContain('你有待领的上周奖金200金币')
    expect(await fund()).toBe(0)

    expect(text(await cmd('领取奖金', '', dave))).toBe('领取到上周群奖池奖金200金币（身价榜第3名）\n当前余额：200金币')
    const [repeat, rows] = await run('领取利息', '', dave)
    expect(text(repeat)).toBe('上周的群奖池奖金你已经领过了')
    expect(rows).toBe(0)
    expect(text(await cmd('上周排行榜', '', dave))).toMatch(ranks) // 领奖后的新余额不能改动旧榜。
  })

  it('升级前的旧身价榜照原值回显，缺少奖池字段也能读', async () => {
    await give('alice', 1500, '爱丽丝')
    const legacyBoard = {
      season: 1,
      startedAt: WED - 7 * DAY,
      endedAt: WED,
      playerCount: 1,
      currency: [{ id: 'alice', name: '爱丽丝', n: 1500 }],
      value: [{ id: 'alice', name: '爱丽丝', n: 100 }],
      slaves: [],
      bank: [{ id: 'alice', name: '爱丽丝', level: 1 }],
    }
    db.sqlite.prepare('UPDATE p_slavemarket_groups SET board = ? WHERE group_id = ?').run(JSON.stringify(legacyBoard), G)
    const [history, rows] = await run('上周排行榜')
    expect(text(history)).toMatch(/上周身价排行榜[^]*🥇 爱丽丝 - 100💎/)
    expect(text(history)).not.toContain('120💎')
    expect(text(history)).toContain('上周群奖池是空的')
    expect(rows).toBe(0)
  })

  it('榜上不足三个人时，在有人头的名额之间分：两个人 62.5 / 37.5', async () => {
    await give('alice', 1000, '爱丽丝', { value: 500 })
    await give('bob', 1000, '鲍勃', { value: 300 })
    await addFund(db, G, 100)
    vi.setSystemTime(WED + 7 * DAY)
    const s = await cmd('银行信息', '', { id: 'alice', name: '爱丽丝' })
    expect(s.replies[0]).toMatch(/爱丽丝 - 62\.5💰\n🥈 鲍勃 - 37\.5💰/)
    expect((await lastPrize())?.winners.map((w) => [w.rank, w.amount])).toEqual([
      [1, 62.5],
      [2, 37.5],
    ])
  })

  it('获奖者发 /领取利息 或 /领取奖金 都能领，领两次不重复；不是获奖者的领不到', async () => {
    await richPool()
    await cmd('银行信息', '', { id: 'dave', name: '戴夫' }) // 跨周后的第一条命令：换期
    expect(text(await cmd('银行信息', '', { id: 'alice', name: '爱丽丝' }))).toContain('你有待领的上周奖金500金币，发 /领取利息 领取')

    const [first, rows] = await run('领取利息', '', { id: 'alice', name: '爱丽丝' })
    expect(text(first)).toBe('领取到上周群奖池奖金500金币（身价榜第1名）\n当前余额：500金币')
    expect(rows).toBe(1)
    expect(await player('alice')).toMatchObject({ currency: 500, data: { prizeClaimed: 1 } })

    // 再领：说清楚是领过了，不是「没有可领的利息」
    const [again, more] = await run('领取奖金', '', { id: 'alice', name: '爱丽丝' })
    expect(text(again)).toBe('上周的群奖池奖金你已经领过了')
    expect(more).toBe(0)
    expect((await player('alice')).currency).toBe(500)
    expect(text(await cmd('银行信息', '', { id: 'alice', name: '爱丽丝' }))).toContain('你目前没有待领的群奖池奖金')

    expect(text(await cmd('领取奖金', '', { id: 'bob', name: '鲍勃' }))).toContain('领取到上周群奖池奖金300金币（身价榜第2名）')

    const [dave, daveRows] = await run('领取利息', '', { id: 'dave', name: '戴夫' })
    expect(text(dave)).toBe('当前没有可领取的利息，每小时结算一次')
    expect(daveRows).toBe(0)
    expect((await player('dave')).currency).toBe(0)
  })

  it('新一期里的利息和上周奖金一起领', async () => {
    await richPool()
    await cmd('银行信息', '', { id: 'dave', name: '戴夫' })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    await cmd('打工') // 新的一期里挣了 16
    vi.setSystemTime(WED + 7 * DAY + 10 * HOUR)
    expect(text(await cmd('领取利息'))).toBe('成功领取利息1.6金币\n领取到上周群奖池奖金500金币（身价榜第1名）\n当前余额：517.6金币')
  })

  it('上一期有奖金、这一期奖池空着：换期后名单是 null，上一期的获奖者不管领没领过都领不到', async () => {
    await richPool()
    await cmd('银行信息', '', { id: 'dave', name: '戴夫' }) // 跨周后的第一条命令：换期
    expect((await lastPrize())?.winners.map((w) => w.id)).toEqual(['alice', 'bob', 'carol'])
    expect(text(await cmd('领取利息'))).toContain('领取到上周群奖池奖金500金币') // 爱丽丝领过了，鲍勃、卡罗尔没领

    // 这一周没人往池里放钱
    vi.setSystemTime(WED + 14 * DAY)
    const [s, rows] = await run('银行信息', '', { id: 'dave', name: '戴夫' })
    expect(s.replies[0]).toContain('上周群奖池是空的')
    expect(rows).toBe(1) // 只写群那一行：名单随榜整体覆盖；奖池空着就不碰奖池那一行
    expect(await lastPrize()).toBeNull()
    expect(await fund()).toBe(0)
    for (const [id, name] of [
      ['alice', '爱丽丝'],
      ['bob', '鲍勃'],
      ['carol', '卡罗尔'],
    ] as const) {
      const [claim, more] = await run('领取奖金', '', { id, name })
      expect(text(claim)).toBe('当前没有可领取的利息，每小时结算一次')
      expect(more).toBe(0)
    }
  })

  it('手动重置也结算奖池', async () => {
    await give('alice', 1000, '爱丽丝', { value: 500 })
    await give('bob', 1000, '鲍勃', { value: 300 })
    await addFund(db, G, 100)
    const ask = await cmd('手动奴隶重置', '', { id: 'alice', name: '爱丽丝', role: 'admin' })
    const ok = await runButton(plugin, 'slave_reset', confirmData(ask), { session: { targetId: G, userId: 'alice' }, ctx: { db, config, services } })
    expect(text(ok.session)).toContain('上周群奖池（共100金币），发 /领取利息 领取奖金')
    expect(text(ok.session)).toMatch(/爱丽丝 - 62\.5💰\n🥈 鲍勃 - 37\.5💰/)
    expect(await fund()).toBe(0)
    expect(text(await cmd('领取奖金', '', { id: 'bob', name: '鲍勃' }))).toContain('领取到上周群奖池奖金37.5金币（身价榜第2名）')
  })
})

describe('竞技', () => {
  beforeEach(() => {
    // 竞技这里验证基础身价与参赛费；自动跑路和买卖报价有各自的集成用例。
    config.balance_value_slope = 0
    config.poverty_count = 0
  })

  /** alice 买了两个奴隶：各花 100 + 10，奖池里有 20 */
  async function ownTwo() {
    await give('alice', 10000)
    await cmd('购买奴隶', '', { id: 'alice', at: [{ id: 's1', name: '一号' }] })
    vi.setSystemTime(WED + 2 * HOUR)
    await cmd('购买奴隶', '', { id: 'alice', at: [{ id: 's2', name: '二号' }] })
  }

  it('决斗输了记负场、没有奖励；参赛费进群奖池', async () => {
    await ownTwo()
    vi.spyOn(Math, 'random').mockReturnValue(0.99) // 一号输
    const [s, rows] = await run('决斗', '1 2')
    expect(text(s)).toContain('决斗结束！二号获胜！')
    expect(text(s)).toContain('参赛费打了水漂')
    // 被买后两个奴隶身价都是 95：败者 −floor(95 × 5%)，胜者 +floor(95 × 10%)
    expect(text(s)).toContain('一号身价下降4，现在为91金币')
    expect(text(s)).toContain('二号身价提升9，现在为104金币')
    expect(text(s)).toContain('你的战绩: 0胜 1负')
    expect((await player('alice')).currency).toBe(10000 - 110 - 110 - 50)
    expect(await fund()).toBe(20 + 50)
    expect(rows).toBe(4) // 主人、两个奴隶、奖池
  })

  it('决斗赢了：发回 10 金币奖励，参赛费剩下的进群奖池', async () => {
    await ownTwo()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const s = text(await cmd('决斗', '1 2'))
    expect(s).toContain('决斗结束！一号获胜！')
    expect(s).toContain('获得10金币奖励')
    expect((await player('alice')).currency).toBe(10000 - 110 - 110 - 50 + 10)
    expect(await fund()).toBe(20 + 40)
  })

  it('决斗对手可以 @，先后顺序按消息里的写法', async () => {
    await ownTwo()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const s = text(await cmd('决斗', '1', { id: 'alice', at: [{ id: 'eve', name: '伊芙' }] }))
    expect(s).toContain('决斗结束！一号获胜！')
    expect(s).toContain('伊芙身价下降')
  })

  it('决斗败者身价下限是 min_value（默认 10），不再是硬编码的 100', async () => {
    await ownTwo()
    vi.spyOn(Math, 'random').mockReturnValue(0.99) // 一号输
    await give('s1', 0, '一号', { value: 50 })
    expect(text(await cmd('决斗', '1 2'))).toContain('一号身价下降2，现在为48金币')
    // 掉到下限就不再掉：10 × 5% 不足 1，还是 10
    vi.setSystemTime(WED + 4 * HOUR)
    await give('s1', 0, '一号', { value: 10 })
    expect(text(await cmd('决斗', '1 2'))).toContain('一号身价下降0，现在为10金币')
  })

  it('败者身价掉穿下限时停在 min_value', async () => {
    config.min_value = 45
    await ownTwo()
    await give('s1', 0, '一号', { value: 46 })
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    expect(text(await cmd('决斗', '1 2'))).toContain('一号身价下降2，现在为45金币')
  })

  it('排位赛奖励用上了基础奖励、胜利加成和段位倍率', async () => {
    await ownTwo()
    vi.spyOn(Math, 'random').mockReturnValue(0) // 事件取第一个（×1.1），对手取 ±300 内第一个，胜
    const s = text(await cmd('参加排位赛', '1'))
    expect(s).toContain('一号 VS 流浪剑客')
    expect(s).toContain('胜利！')
    // 1000 分赢 800 分：+7；(10 + 0.7) × 白银 1.2 × (1 + 0.2) = 15.4
    expect(s).toContain('分数变化: +7')
    expect(s).toContain('获得奖励: 15金币')
    expect(s).toContain('当前段位: 白银')
  })

  it('排位赛胜率看身价：奴隶身价比对手的「身价」越高越容易赢（采样）', async () => {
    config.ignore_cd_users = ['alice'] // 无视冷却，连着打
    await give('alice', 100000)
    await give('s1', 0, '一号', { master: 'alice', data: { boughtAt: 1 } })
    vi.spyOn(Math, 'random').mockImplementation(seeded(20260923))
    const winRate = async (value: number) => {
      let wins = 0
      for (let i = 0; i < 1000; i++) {
        // 每一场都从同样的身价、同样的 1000 分打起（匹配到的是同一批对手）
        db.sqlite.prepare('UPDATE p_slavemarket_players SET value = ?, data = ? WHERE group_id = ? AND user_id = ?').run(value, '{}', G, 's1')
        if (text(await cmd('参加排位赛', '1')).includes('胜利！')) wins++
      }
      return wins / 1000
    }
    const high = await winRate(100000)
    const even = await winRate(100)
    const low = await winRate(10)
    // 胜率 = clamp(50% + 20% × log2(奴隶身价 ÷ 对手身价), 30%, 70%) × 事件效果（0.9 ~ 1.2，平均约 1.06）：
    // 身价是对手的上千倍时顶在 70%，和对手（分数 × 0.1，即 80 ~ 130）差不多时在 50% 上下，只有对手的十分之一时掉到 30%
    expect(high).toBeGreaterThan(0.6)
    expect(even).toBeGreaterThan(0.4)
    expect(even).toBeLessThan(0.65)
    expect(low).toBeLessThan(0.45)
  }, 20000)

  it('一键训练：休息中、金币不足不算失败', async () => {
    await ownTwo()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    await cmd('训练', '1')
    const s = text(await cmd('一键训练'))
    expect(s).toContain('成功 1 · 失败 0 · 跳过 1')
  })
})

describe('每周重置', () => {
  it('跨周后第一条命令先发上周回顾，再按新的一周算', async () => {
    await give('alice', 500, '爱丽丝')
    vi.setSystemTime(WED + 7 * DAY)
    const s = await cmd('银行信息')
    expect(s.replies).toHaveLength(2)
    expect(s.replies[0]).toContain('🔄 每周重置已自动执行！重置了1个玩家数据')
    expect(s.replies[0]).toContain('爱丽丝 - 500💰')
    expect(s.replies[1]).toContain('当前余额：0金币')
    expect(text(await cmd('上周排行榜'))).toContain('上周金币排行榜')
  })

  it('手动重置：按钮只许发起人点，只清本群，点第二次失效', async () => {
    await give('alice', 500)
    const ask = await cmd('手动奴隶重置', '', { id: 'alice', role: 'admin' })
    const data = confirmData(ask)

    const stranger = await runButton(plugin, 'slave_reset', data, { session: { targetId: G, userId: 'mallory' }, ctx: { db, config, services } })
    expect(stranger.code).toBe(4)

    const ok = await runButton(plugin, 'slave_reset', data, { session: { targetId: G, userId: 'alice' }, ctx: { db, config, services } })
    expect(text(ok.session)).toContain('✅ 手动重置完成！')
    expect((await player('alice')).currency).toBe(0)

    const again = await runButton(plugin, 'slave_reset', data, { session: { targetId: G, userId: 'alice' }, ctx: { db, config, services } })
    expect(text(again.session)).toBe('本群已经重置过了，这个按钮失效了')
  })

  it('关掉每周重置：跨周不换期、奖池不动，只在 /手动奴隶重置 时结算', async () => {
    config = { ...defaultConfig, weekly_reset_enabled: false }
    await give('alice', 1000, '爱丽丝', { value: 500 })
    await give('bob', 1000, '鲍勃', { value: 300 })
    await addFund(db, G, 100)
    vi.setSystemTime(WED + 30 * DAY)
    const [s, rows] = await run('银行信息', '', { id: 'bob', name: '鲍勃' })
    expect(s.replies).toHaveLength(1) // 不换期，也就没有回顾
    expect(rows).toBe(0)
    expect(await fund()).toBe(100)
    expect(await player('bob')).toMatchObject({ currency: 1000, value: 300 })

    const ask = await cmd('手动奴隶重置', '', { id: 'alice', name: '爱丽丝', role: 'admin' })
    const ok = await runButton(plugin, 'slave_reset', confirmData(ask), { session: { targetId: G, userId: 'alice' }, ctx: { db, config, services } })
    expect(text(ok.session)).toMatch(/上周群奖池（共100金币）[\s\S]*爱丽丝 - 62\.5💰/)
    expect(text(await cmd('领取奖金', '', { id: 'alice', name: '爱丽丝' }))).toContain('领取到上周群奖池奖金62.5金币')
  })

  it('奴隶重置帮助：说清楚奖池的来源和结算时机', async () => {
    const s = text(await cmd('奴隶重置帮助'))
    expect(s).toContain('决斗参赛费里没作为奖励发回的部分都进群奖池')
    expect(s).toContain('关掉每周重置时，奖池只在 /手动奴隶重置 时结算')
  })
})

const EXPIRE = WED + 60 * 1000

describe('轮盘', () => {
  it('打字直开：押红开出红，返还含本金，赢的钱抽成进群奖池', async () => {
    await give('alice', 1000)
    land(16)
    const [s, rows] = await run('轮盘', '500 红')
    expect(text(s)).toBe('🎲 开出 16 · 🔴红\n🎉 你押🔴红，押中了！净赚475金币（25金币进群奖池）\n现在有1475金币')
    expect((await player('alice')).currency).toBe(1000 - 500 + 1000 - 25)
    expect(await fund()).toBe(25)
    expect(rows).toBe(2) // 玩家行、奖池
  })

  it('奖池入账失败时说明抽成没有入池，但玩家余额仍正确结算', async () => {
    await give('alice', 1000)
    const realRun = db.run.bind(db)
    db.run = async (sql, ...params) => {
      if (sql.includes('INSERT INTO {pools}')) throw new Error('奖池暂不可用')
      return realRun(sql, ...params)
    }
    land(16)
    const { session, warn } = await cmdWithLogger('轮盘', '500 红')
    expect(text(session)).toContain('净赚475金币（已扣25金币抽成，奖池入账失败）')
    expect(warn).toHaveBeenCalledOnce()
    expect((await player('alice')).currency).toBe(1475)
    expect(await fund()).toBe(0)
  })

  it('返还超出可安全结算的范围时拒绝下注', async () => {
    config = { ...defaultConfig, roulette_green_payout: Number.MAX_SAFE_INTEGER }
    await give('alice', 1000)
    const [s, rows] = await run('轮盘', '500 绿')
    expect(text(s)).toContain('赔率或抽成配置不合规')
    expect(rows).toBe(0)
    expect((await player('alice')).currency).toBe(1000)
  })

  it('押红开出绿（0）或黑：输，注没了，不进奖池', async () => {
    await give('alice', 1000)
    land(0)
    const [zero, rows] = await run('轮盘', '500 红')
    expect(text(zero)).toBe('🎲 开出 0 · 🟢绿\n😢 你押🔴红，没押中，500金币没了\n现在有500金币')
    expect(rows).toBe(1) // 只写玩家行：扣钱、记冷却

    vi.setSystemTime(WED + 60 * 1000) // 冷却刚好过去
    land(2)
    const [black, more] = await run('轮盘', '500 红')
    expect(text(black)).toBe('🎲 开出 2 · ⚫黑\n😢 你押🔴红，没押中，500金币没了\n现在有0金币')
    expect(more).toBe(1)
    expect(await fund()).toBe(0)
  })

  it('押绿开出 0：返 36 倍（含本金），税前赚 35 倍，抽成照扣', async () => {
    await give('alice', 1000)
    land(0)
    const [s, rows] = await run('轮盘', '100 绿')
    expect(text(s)).toBe('🎲 开出 0 · 🟢绿\n🎉 你押🟢绿，押中了！净赚3325金币（175金币进群奖池）\n现在有4325金币')
    expect((await player('alice')).currency).toBe(1000 - 100 + 3600 - 175)
    expect(await fund()).toBe(175)
    expect(rows).toBe(2)
  })

  it('颜色认中英文、不分大小写，金额和颜色先后随意；别名 /轮盘赌、/roulette 也能触发', async () => {
    config = { ...defaultConfig, ignore_cd_users: ['alice'] } // 连着开，不用等冷却
    await give('alice', 1000)
    land(2) // 2 是黑
    expect(text(await cmd('轮盘', '黑 100'))).toContain('🎲 开出 2 · ⚫黑\n🎉 你押⚫黑，押中了！净赚95金币（5金币进群奖池）')
    expect(text(await cmd('轮盘赌', 'BLACK 100'))).toContain('🎉 你押⚫黑，押中了')
    expect(text(await cmd('roulette', '100 black'))).toContain('🎉 你押⚫黑，押中了')
    land(36) // 红号里最大的
    expect(text(await cmd('轮盘', 'RED 100'))).toContain('🎲 开出 36 · 🔴红\n🎉 你押🔴红，押中了')
    land(0)
    expect(text(await cmd('轮盘', 'Green 100'))).toContain('🎉 你押🟢绿，押中了！净赚3325金币')
    // 五局都开了：四局押中红 / 黑各到账 95，一局押绿到账 3325
    expect((await player('alice')).currency).toBe(1000 + 95 * 4 + 3325)
  })

  it('不会用就回用法，不写库：金额不是正整数、只给颜色、颜色不认识、同一个给了两遍', async () => {
    await give('alice', 1000)
    for (const args of ['0 红', '-5 红', '5.5 红', 'abc', '红', '500 紫', '500 红 黑', '500 600 红', '红 500 600', '一 500']) {
      const [s, rows] = await run('轮盘', args)
      expect(text(s), args).toMatch(/^用法：\n\/轮盘 —— /)
      // 用法里要点明打字是发不出按键时的退路
      expect(text(s), args).toContain('发不出按键时，直接打字：/轮盘 金额 红')
      expect(rows, args).toBe(0)
    }
    expect(await player('alice')).toMatchObject({ currency: 1000, data: {} })
  })

  it('低于下限、高于上限都不开：打字直开和只带金额都先拦下，不发键盘', async () => {
    await give('alice', 100000)
    for (const [args, reply] of [
      ['99 红', '押得太少了：一注至少100金币'],
      ['5001 红', '押得太多了：一注最多5000金币'],
      ['99', '押得太少了：一注至少100金币'],
      ['5001', '押得太多了：一注最多5000金币'],
    ] as const) {
      const [s, rows] = await run('轮盘', args)
      expect(s.replies, args).toEqual([reply])
      expect(rows, args).toBe(0)
    }
  })

  it('余额不够不开，不写库、不记冷却', async () => {
    await give('alice', 400)
    const [s, rows] = await run('轮盘', '500 红')
    expect(text(s)).toBe('余额不足：押500金币，你只有400金币')
    expect(rows).toBe(0)
    expect(await player('alice')).toMatchObject({ currency: 400, data: {} })

    // 没记冷却：钱一到手马上能开
    await give('alice', 1000)
    land(16)
    expect(text(await cmd('轮盘', '500 红'))).toContain('押中了')
  })

  it('冷却 60 秒：冷却中提示剩余时间、不写库；过了能再开；无视冷却名单里的人不用等', async () => {
    await give('alice', 100000)
    land(2)
    await cmd('轮盘', '100 黑')
    vi.setSystemTime(WED + 1000)
    const [waiting, rows] = await run('轮盘', '100 黑')
    expect(text(waiting)).toBe('轮盘冷却中，剩余时间：59秒')
    expect(rows).toBe(0)
    vi.setSystemTime(WED + 59 * 1000)
    expect(text(await cmd('轮盘', '100 黑'))).toBe('轮盘冷却中，剩余时间：1秒')
    vi.setSystemTime(WED + 60 * 1000)
    expect(text(await cmd('轮盘', '100 黑'))).toContain('🎲 开出 2 · ⚫黑')

    config = { ...defaultConfig, ignore_cd_users: ['alice'] }
    expect(text(await cmd('轮盘', '100 黑'))).toContain('🎲 开出 2 · ⚫黑')
  })

  it('抽成配成 0：赢了不入池、文案不提奖池；返还倍数配成 1：净赚 0、税 0', async () => {
    config = { ...defaultConfig, roulette_tax_rate: 0 }
    await give('alice', 1000)
    land(16)
    const [s, rows] = await run('轮盘', '500 红')
    expect(text(s)).toBe('🎲 开出 16 · 🔴红\n🎉 你押🔴红，押中了！净赚500金币\n现在有1500金币')
    expect(await fund()).toBe(0)
    expect(rows).toBe(1) // 只有玩家行

    config = { ...defaultConfig, roulette_red_black_payout: 1 }
    vi.setSystemTime(WED + 60 * 1000)
    land(16)
    const [even, more] = await run('轮盘', '500 红')
    expect(text(even)).toBe('🎲 开出 16 · 🔴红\n🎉 你押🔴红，押中了！净赚0金币\n现在有1500金币')
    expect(await fund()).toBe(0)
    expect(more).toBe(1)
  })

  it('/轮盘 金额：发一排颜色按键，点一个就开；再点、别人点、过了 60 秒点都不开', async () => {
    await give('alice', 1000, '爱丽丝', { value: 300, master: 'bob' })
    const [s, rows] = await run('轮盘', '500')
    expect(rows).toBe(0) // 发键盘不写库
    expect(s.replies).toHaveLength(1)
    const { content, buttons } = keyboardReply(s)
    expect(content).toBe(
      ['🎲 轮盘 · 下注 500 金币', '60 秒内点一个颜色开转', '🔴 红 / ⚫ 黑：18/37，押中返 ×2', '🟢 绿：1/37，押中返 ×36'].join('\n'),
    )
    expect(buttons).toHaveLength(1)
    const [red] = buttons[0]!
    expect(buttons[0]!.map((b) => b.action.data)).toEqual([`r:500:${EXPIRE}:alice:${G}`, `b:500:${EXPIRE}:alice:${G}`, `g:500:${EXPIRE}:alice:${G}`])
    expect(buttons[0]!.map((b) => b.render_data.label)).toEqual(['🔴红 500', '⚫黑 500', '🟢绿 500'])
    expect(buttons[0]!.map((b) => b.render_data.style)).toEqual([3, 0, 1])
    expect(buttons[0]!.map((b) => b.render_data.visited_label)).toEqual(['已押红 500', '已押黑 500', '已押绿 500'])
    expect(buttons[0]!.map((b) => b.id)).toEqual(['roulette', 'roulette_2', 'roulette_3'])
    for (const b of buttons[0]!) {
      expect(b.group_id).toBe(String(EXPIRE)) // 同一组：点一个其余置灰
      expect(b.action.permission).toEqual({ type: 0, specify_user_ids: ['alice'] }) // 只许发起人点
    }

    land(16)
    const ok = await press(red!.action.data!)
    expect(text(ok.session)).toBe('🎲 开出 16 · 🔴红\n🎉 你押🔴红，押中了！净赚475金币（25金币进群奖池）\n现在有1475金币')
    expect(ok.rows).toBe(2) // 玩家行、奖池
    // 不碰身价和主仆关系；开过哪一局记在同一行里
    expect(await player('alice')).toMatchObject({ currency: 1475, value: 300, master: 'bob', data: { rouletteAt: WED, rouletteRound: EXPIRE } })

    // 同一条消息再点一次：开过了（防重放排在冷却前面，说的就是这句）
    const again = await press(red!.action.data!)
    expect(text(again.session)).toBe('这一局已经开过了，要再来一局重新发 /轮盘')
    expect(again.rows).toBe(0)

    // 别人点：无权限
    const stranger = await press(red!.action.data!, { id: 'mallory' })
    expect(stranger.code).toBe(4)
    expect(stranger.session.replies).toHaveLength(0)

    // 过了 60 秒再点：过期
    vi.setSystemTime(EXPIRE + 1)
    const black = buttons[0]![1]!
    const late = await press(black.action.data!, { id: 'alice', buttonId: black.id })
    expect(text(late.session)).toBe('这一局已经过了 60 秒，重新发 /轮盘 开一局')
    expect(late.rows).toBe(0)
    expect((await player('alice')).currency).toBe(1475)
  })

  it('按键数据解析不了或有效期异常就回应失败；私聊里点不了', async () => {
    const invalid = [
      '', `r:500:${EXPIRE}:alice`, `r:500:${EXPIRE}:alice:${G}:extra`,
      `x:500:${EXPIRE}:alice:${G}`, `r:0:${EXPIRE}:alice:${G}`, `r:5.5:${EXPIRE}:alice:${G}`,
      `r:500:abc:alice:${G}`, `r:500:0:alice:${G}`, `r:500:${EXPIRE + 1}:alice:${G}`,
      `r:500:${EXPIRE}::${G}`, `r:500:${EXPIRE}:alice:`,
    ]
    for (const bad of invalid) expect((await press(bad)).code, JSON.stringify(bad)).toBe(1)
    const mine = `r:500:${EXPIRE}:alice:${G}`
    expect((await press(mine, { id: 'alice', scene: 'c2c' })).code).toBe(4)
    expect(db.rowsWritten).toBe(0)
  })

  it('按键按点击时的配置检查下注上下限，失败不写库也不消耗菜单', async () => {
    await give('alice', 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    config = { ...defaultConfig, roulette_min_bet: 600 }
    const below = await press(data)
    expect(text(below.session)).toBe('押得太少了：一注至少600金币')
    expect(below.rows).toBe(0)
    config = { ...defaultConfig, roulette_max_bet: 400 }
    const above = await press(data)
    expect(text(above.session)).toBe('押得太多了：一注最多400金币')
    expect(above.rows).toBe(0)
    config = { ...defaultConfig }
    land(16)
    expect(text((await press(data)).session)).toContain('押中了')
  })

  it('发出键盘后、点之前钱被花掉了：点的时候提示余额不够，不写库，这一局还能等钱回来再点', async () => {
    await give('alice', 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    await give('alice', 100)
    const broke = await press(data)
    expect(text(broke.session)).toBe('余额不足：押500金币，你只有100金币')
    expect(broke.rows).toBe(0)

    // 没开成就不算开过，也没记冷却
    await give('alice', 1000)
    land(16)
    expect(text((await press(data)).session)).toContain('押中了')
    expect((await player('alice')).currency).toBe(1475)
  })

  it('/轮盘：九宫格每行一个预设金额（100 / 500 / 1000），点 500 那行的绿开出 0 就是 36 倍', async () => {
    await give('alice', 1000)
    const [s, rows] = await run('轮盘')
    expect(rows).toBe(0)
    const { content, buttons } = keyboardReply(s)
    expect(content.split('\n')).toEqual([
      '🎲 轮盘 · 点一格开转（60 秒内）',
      '🔴 红 / ⚫ 黑：18/37，押中返 ×2',
      '🟢 绿：1/37，押中返 ×36',
      '要下别的数（或发不出按键时）：/轮盘 金额 红',
    ])
    expect(buttons.map((row) => row.map((b) => b.render_data.label))).toEqual([
      ['🔴红 100', '⚫黑 100', '🟢绿 100'],
      ['🔴红 500', '⚫黑 500', '🟢绿 500'],
      ['🔴红 1000', '⚫黑 1000', '🟢绿 1000'],
    ])
    expect(buttons.map((row) => row.map((b) => b.action.data?.split(':').slice(0, 2).join(':')))).toEqual([
      ['r:100', 'b:100', 'g:100'],
      ['r:500', 'b:500', 'g:500'],
      ['r:1000', 'b:1000', 'g:1000'],
    ])
    // 整个九宫格是一组：点一格全灰，但每个按键的 ID 都不同
    expect(new Set(buttons.flat().map((b) => b.group_id))).toEqual(new Set([String(EXPIRE)]))
    expect(new Set(buttons.flat().map((b) => b.id)).size).toBe(9)

    land(0)
    const green = buttons[1]![2]!
    const click = await press(green.action.data!, { id: 'alice', buttonId: green.id })
    expect(text(click.session)).toContain('🎉 你押🟢绿，押中了！净赚16625金币（875金币进群奖池）')
    expect((await player('alice')).currency).toBe(1000 - 500 + 18000 - 875)
    // 换一格再点也是开过了
    expect(text((await press(buttons[0]![0]!.action.data!)).session)).toBe('这一局已经开过了，要再来一局重新发 /轮盘')
  })

  it('九宫格的预设金额跟着上下限走：最高下注 300 只剩一行 100；比最低下注还小就不发键盘', async () => {
    await give('alice', 1000)
    config = { ...defaultConfig, roulette_max_bet: 300 }
    const few = keyboardReply(await cmd('轮盘'))
    expect(few.buttons.map((row) => row.map((b) => b.render_data.label))).toEqual([['🔴红 100', '⚫黑 100', '🟢绿 100']])

    config = { ...defaultConfig, roulette_max_bet: 50 }
    const [none, rows] = await run('轮盘')
    expect(none.replies).toEqual(['轮盘的最低下注（100）比最高下注（50）还高，找管理员改好配置再玩'])
    expect(rows).toBe(0)
  })

  it('金额太长放不进按键时，在标题列出完整金额，按钮用行号对应', async () => {
    config = { ...defaultConfig, roulette_min_bet: 1000001, roulette_max_bet: 10000010 }
    const { content, buttons } = keyboardReply(await cmd('轮盘'))
    expect(content).toContain('第1档：1000001 金币')
    expect(content).toContain('第2档：5000005 金币')
    expect(content).toContain('第3档：10000010 金币')
    expect(buttons.map((row) => row[0]!.render_data.label)).toEqual(['🔴红 1档', '🔴红 2档', '🔴红 3档'])
    for (const b of buttons.flat()) expect(b.render_data.label.length).toBeLessThanOrEqual(10)
  })

  it('机器人发不出按键（没有 markdown 权限）：退回文字让人打字，不写库', async () => {
    await give('alice', 1000)
    const written = db.rowsWritten
    const fallback = '发不出按键（机器人可能没有 markdown 权限）。直接打字开：/轮盘 金额 红（或 黑、绿）'
    const amount = await cmdNoKeyboard('轮盘', '500')
    expect(amount.replies).toEqual([fallback])
    const grid = await cmdNoKeyboard('轮盘')
    expect(grid.replies).toEqual([fallback])
    expect(db.rowsWritten - written).toBe(0)
    // 打字照样能开
    land(16)
    expect(text(await cmd('轮盘', '500 红'))).toContain('押中了')
  })

  it('按键和命令走同一个外壳：跨周后的第一次点击先发上周回顾，再按新一期的数据算', async () => {
    await give('alice', 500)
    vi.setSystemTime(MONDAY - 30 * 1000) // 周日 23:59:30，还在上一周
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    vi.setSystemTime(MONDAY + 10 * 1000)
    const click = await press(data)
    expect(click.session.replies).toHaveLength(2)
    expect(click.session.replies[0]).toContain('🔄 每周重置已自动执行！重置了1个玩家数据')
    // 换期后余额归零：这一局押不起，只写了群那一行
    expect(click.session.replies[1]).toBe('余额不足：押500金币，你只有0金币')
    expect(click.rows).toBe(1)
  })

  it('周重置后领到奖金也不能重放上一期已结算的菜单', async () => {
    await give('alice', 1000)
    await addFund(db, G, 500)
    vi.setSystemTime(MONDAY - 30 * 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    land(16)
    expect(text((await press(data)).session)).toContain('押中了')

    vi.setSystemTime(MONDAY + 10 * 1000)
    expect(text(await cmd('领取利息'))).toContain('领取到上周群奖池奖金525金币')
    const replay = await press(data)
    expect(text(replay.session)).toContain('已经开过了')
    expect(replay.rows).toBe(0)
    expect((await player('alice')).currency).toBe(525)
  })

  it('无视冷却也挡住交错重放：结算 A、再结算 B，打字开局后 A 和 B 都不能再开', async () => {
    config = { ...defaultConfig, ignore_cd_users: ['alice'] }
    await give('alice', 1000)
    const a = keyboardReply(await cmd('轮盘', '100')).buttons[0]![0]!.action.data!
    vi.setSystemTime(WED + 1000)
    const b = keyboardReply(await cmd('轮盘', '100')).buttons[0]![0]!.action.data!

    land(0)
    expect(text((await press(a)).session)).toContain('没押中')
    const lostReplay = await press(a)
    expect(text(lostReplay.session)).toContain('已经开过了')
    expect(lostReplay.rows).toBe(0)
    land(16)
    expect(text((await press(b)).session)).toContain('押中了')
    expect(text(await cmd('轮盘', '100 红'))).toContain('押中了')
    for (const data of [a, b]) {
      const replay = await press(data)
      expect(text(replay.session)).toBe('这一局已经开过了，要再来一局重新发 /轮盘')
      expect(replay.rows).toBe(0)
    }
    expect((await player('alice')).currency).toBe(1090)
    expect(await fund()).toBe(10)
  })

  it('轮盘按键不能移到别的群：即使点的人是发起人，也返回无权限且不写库', async () => {
    await give('alice', 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    const other = await press(data, { id: 'alice', targetId: 'OTHER_GROUP' })
    expect(other.code).toBe(4)
    expect(other.session.replies).toEqual([])
    expect(other.rows).toBe(0)
  })

  it('玩家读完后群已换期：中止轮盘结算，不写旧期余额也不入池', async () => {
    await give('alice', 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    const before = raw('alice')
    const realRun = db.run.bind(db)
    let reset = false
    db.run = async (sql, ...params) => {
      if (!reset && sql.includes('INSERT INTO {players}')) {
        reset = true
        expect(await manualReset(db, G, 1, WED + 1, config)).not.toBeNull()
      }
      return realRun(sql, ...params)
    }
    land(16)
    const result = await press(data)
    expect(reset).toBe(true)
    expect(text(result.session)).toContain('本群刚刚换期，本次操作已中止')
    expect(result.session.acks).toEqual([1])
    expect(result.rows).toBe(1) // 只有手动换期的群行
    expect(raw('alice')).toEqual(before)
    expect(await fund()).toBe(0)
  })

  it('退群清档、重新拿到金币后，仍不能再点已结算的菜单', async () => {
    await give('alice', 1000)
    await give('bob', 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    land(16)
    expect(text((await press(data)).session)).toContain('押中了')
    await removeMember(db, G, 'alice', WED + 1)
    expect(await player('alice')).toMatchObject({ currency: 0, data: { rouletteRound: EXPIRE } })
    expect(await marketEntries()).toHaveLength(1)
    vi.setSystemTime(WED + 1000)
    expect(text(await cmd('转账', '500', { id: 'bob', at: [{ id: 'alice' }] }))).toContain('成功转账')
    const replay = await press(data)
    expect(text(replay.session)).toContain('已经开过了')
    expect(replay.session.acks).toEqual([3])
    expect(replay.rows).toBe(0)
    expect((await player('alice')).currency).toBe(500)
    expect(await fund()).toBe(75)
  })

  it('同一局的两下同时进来：只开一次，钱只扣一遍', async () => {
    await give('alice', 1000)
    const data = keyboardReply(await cmd('轮盘', '500')).buttons[0]![0]!.action.data!
    land(16)
    // 第一下读完、写回之前，第二下先写了进去
    const realRun = db.run.bind(db)
    let raced = false
    db.run = async (sql, ...params) => {
      if (!raced && sql.includes('INSERT INTO {players}')) {
        raced = true
        const second = await runButton(plugin, 'roulette', data, { session: { targetId: G, userId: 'alice' }, ctx: { db, config, services } })
        expect(text(second.session)).toContain('押中了')
      }
      return realRun(sql, ...params)
    }
    const first = await press(data)
    expect(raced).toBe(true)
    // 第一下带着旧的版本号写不进去，重读时看到这一局已经开过了
    expect(text(first.session)).toBe('这一局已经开过了，要再来一局重新发 /轮盘')
    expect((await player('alice')).currency).toBe(1475)
    expect(await fund()).toBe(25)
  })

  it('帮助：规则说明里的轮盘，数字从配置来，冷却不是整分钟时说秒；抽成是 0 就不提；指令表里有「小游戏」', async () => {
    const s = text(await cmd('奴隶帮助'))
    expect(s).toContain(
      '轮盘：押红、黑（各 18/37）或绿（开出 0，1/37）：押中红 / 黑返 2 倍、押中绿返 36 倍（含本金），没押中注就没了。一注 100–5000 金币，冷却 1分钟，赢的钱抽 5% 进群奖池。不改变基础身价或主仆关系',
    )
    expect(s).toMatch(/【小游戏】\n\/轮盘 \[金额\] \[红\|黑\|绿\] - .*按键需要 markdown 权限/)
    // 奖池的进项里多了轮盘的抽成（重置帮助里也是同一份清单）
    for (const reply of [s, text(await cmd('奴隶重置帮助'))]) {
      expect(reply).toContain('抢劫失败的罚金、轮盘赢钱的抽成、决斗参赛费里没作为奖励发回的部分都进群奖池')
    }

    config = { ...defaultConfig, roulette_cooldown: 90, roulette_min_bet: 5, roulette_max_bet: 500, roulette_tax_rate: 0 }
    const tuned = text(await cmd('奴隶帮助'))
    expect(tuned).toContain('一注 5–500 金币，冷却 90秒。不改变基础身价或主仆关系')
    expect(tuned).toContain('抢劫失败的罚金、决斗参赛费里没作为奖励发回的部分都进群奖池')
    expect(tuned).not.toContain('轮盘赢钱的抽成')
    expect(text(await cmd('奴隶重置帮助'))).not.toContain('轮盘赢钱的抽成')
  })
})

describe('出图', () => {
  it('t2i 有 renderUrl 时发图片地址，渲染失败退回文字', async () => {
    const renderUrl = vi.fn().mockResolvedValue({ url: 'https://t2i.example/text2img/data/x.jpeg' })
    services = { t2i: { renderUrl } }
    await give('alice', 100, '<b>爱丽丝</b>')
    const s = await cmd('奴隶身价排行榜')
    expect(s.replies[0]).toEqual({ image: { url: 'https://t2i.example/text2img/data/x.jpeg' } })
    expect(renderUrl.mock.calls[0]![0]).toContain('&#60;b&#62;爱丽丝')

    renderUrl.mockRejectedValue(new Error('down'))
    expect(text(await cmd('奴隶身价排行榜'))).toContain('身价排行榜')
  })
})

describe('指令表', () => {
  const commands = () => normalizePlugin(plugin).commands
  const allNames = () => commands().flatMap((c) => [c.name, ...(c.aliases ?? [])])

  it('存取款的三个命令删了：金币就是银行余额', () => {
    const all = allNames()
    expect(all).not.toContain('存款')
    expect(all).not.toContain('一键存款')
    expect(all).not.toContain('取款')
    expect(all).toEqual(expect.arrayContaining(['转账', '升级信用', '一键升级信用', '银行信息', '领取利息']))
  })

  it('/领取奖金 是 /领取利息 的别名', () => {
    const claim = commands().find((c) => c.name === '领取利息')
    expect(claim?.aliases).toEqual(['领取奖金'])
    expect(allNames()).toContain('领取奖金')
  })

  it('/轮盘 及其别名在指令表里，所有格子的 ID 都映射到同一个回调', () => {
    const roulette = commands().find((c) => c.name === '轮盘')
    expect(roulette?.aliases).toEqual(['轮盘赌', 'roulette'])
    expect(roulette?.usage).toBe('/轮盘 · /轮盘 金额 · /轮盘 金额 红')
    const buttons = normalizePlugin(plugin).buttons.filter((b) => b.id === 'roulette' || b.id.startsWith('roulette_'))
    expect(buttons).toHaveLength(9)
    expect(new Set(buttons.map((b) => b.handler)).size).toBe(1)
  })

  it('每条命令都放得进 QQ 指令面板：名称宽度 ≤14、描述 ≤30（汉字算 2），不用等构建时的截断警告', () => {
    const width = (s: string) => [...s].reduce((w, ch) => w + (ch.codePointAt(0)! <= 0x7f ? 1 : 2), 0)
    for (const c of commands()) {
      expect([c.name, ...(c.aliases ?? [])].some((n) => width(n) <= 14), c.name).toBe(true)
      if (c.description) expect(width(c.description), c.name).toBeLessThanOrEqual(30)
    }
  })
})
