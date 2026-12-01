import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultConfig } from '../src/config.js'
import { type Bank, type PlayerRow, defaultLiveValue, liveValue, randInt, settleInterest, toPlayer } from '../src/model.js'
import { colorOf, parseBet, parseRound, presetBets } from '../src/commands/roulette.js'
import { marketOrder } from '../src/commands/trade.js'
import {
  type Board,
  type FundPrize,
  type GroupState,
  addFund,
  fundAmount,
  initSchema,
  loadPoor,
  loadPlayers,
  loadSeason,
  manualReset,
  poorOf,
  prizeOf,
  prune,
  removeMember,
  savePlayers,
} from '../src/store.js'
import { CALENDAR_WEEK, weekIndex, weekStart } from '../src/time.js'
import { createSqliteDB, type TestDB } from './sqlite.js'

const cfg = { ...defaultConfig }
const G = 'GROUP1'
const DAY = 86400000
const HOUR = 3600000
/** 2026-09-23 周三 12:00 北京时间 */
const WED = Date.UTC(2026, 8, 23, 4, 0, 0)

let db: TestDB
beforeEach(async () => {
  db = createSqliteDB()
  await initSchema(db)
})
afterEach(() => {
  vi.restoreAllMocks()
})

async function group(now = WED): Promise<GroupState> {
  return (await loadSeason(db, G, now, cfg)).state
}

/** 群行里存的那一份榜：换期时连同新期号一起整体覆盖写 */
function storedBoard(): Board | null {
  const row = db.sqlite.prepare('SELECT board FROM p_slavemarket_groups WHERE group_id = ?').get(G) as { board: string | null } | undefined
  return row?.board ? (JSON.parse(row.board) as Board) : null
}

describe('周序号', () => {
  it('按北京时间的周一 0 点切', () => {
    const mondayMidnight = Date.UTC(2026, 8, 27, 16, 0, 0) // 北京 9/28 周一 00:00
    expect(weekIndex(mondayMidnight - 1, CALENDAR_WEEK) + 1).toBe(weekIndex(mondayMidnight, CALENDAR_WEEK))
    expect(weekStart(weekIndex(mondayMidnight, CALENDAR_WEEK), CALENDAR_WEEK)).toBe(mondayMidnight)
    // 周日 20:30 切
    const b = { day: 0, hour: 20, minute: 30 }
    const sunday = Date.UTC(2026, 8, 27, 12, 30, 0) // 北京 9/27 周日 20:30
    expect(weekIndex(sunday - 1, b) + 1).toBe(weekIndex(sunday, b))
  })
})

describe('model 的纯函数', () => {
  it('实时身价按到账余额双向浮动，封顶、保留两位小数并守住身价下限', () => {
    expect(defaultLiveValue(cfg)).toBe(90)
    const quote = (currency: number, value = 100) => liveValue({ value, currency, master: '', directCount: 0 }, cfg)
    expect([quote(0), quote(499), quote(500), quote(501), quote(1500), quote(3000)]).toEqual([90, 99.98, 100, 100.02, 120, 120])
    expect(quote(500.76)).toBe(100.02)
    expect(quote(0, 13)).toBe(10)
    const fresh = { value: 100, currency: 0, master: '', directCount: 0 }
    expect(liveValue(fresh, { ...cfg, balance_value_threshold: 3000 })).toBe(80)
    expect(liveValue(fresh, { ...cfg, balance_value_slope: 0 })).toBe(100)
    expect(liveValue(fresh, { ...cfg, balance_value_cap: 0 })).toBe(100)
  })
  it('有主扣减、直属加成和余额浮动叠加，各自可以关闭', () => {
    const player = { value: 100, currency: 500, master: 'owner', directCount: 3 }
    expect(liveValue(player, cfg)).toBe(101)
    expect(liveValue({ ...player, directCount: 0 }, cfg)).toBe(92)
    expect(liveValue({ ...player, directCount: 4 }, cfg)).toBe(104)
    expect(liveValue({ ...player, directCount: 5, currency: 1500 }, cfg)).toBe(124)
    expect(liveValue({ ...player, master: '' }, cfg)).toBe(109)
    expect(liveValue(player, { ...cfg, master_value_penalty: 0 })).toBe(109)
    expect(liveValue(player, { ...cfg, direct_slave_value_bonus: 0 })).toBe(92)
    expect(liveValue(player, { ...cfg, direct_slave_value_cap: 0 })).toBe(92)
    expect(liveValue({ ...player, currency: 1500 }, { ...cfg, balance_value_slope: 0 })).toBe(101)
    expect(liveValue({ ...player, value: 10, currency: 0 }, cfg)).toBe(10)
    expect(liveValue(player, { ...cfg, master_value_penalty: 2.25, direct_slave_value_bonus: 1.32, direct_slave_value_cap: 3.5 })).toBe(101.25)
  })
  it('settleInterest：interestAt 坏掉时不动 bank，不会把 accrued 带成 NaN', () => {
    for (const interestAt of [Number.NaN, undefined, 'yesterday', Number.POSITIVE_INFINITY]) {
      const bank: Bank = { level: 1, limit: 1000, upgradePrice: 100, interestAt: interestAt as never, interestBase: 1000, accrued: 5 }
      const before = { ...bank }
      settleInterest(bank, cfg, WED + 10 * HOUR)
      expect(bank).toEqual(before) // accrued 还是 5
    }
    // 时间戳正常时照常结算
    const ok: Bank = { level: 1, limit: 1000, upgradePrice: 100, interestAt: WED, interestBase: 1000, accrued: 5 }
    settleInterest(ok, cfg, WED + 10 * HOUR)
    expect(ok).toMatchObject({ accrued: 105, interestAt: WED + 10 * HOUR })
  })

  it('randInt：端点先取整，结果落在取整后的闭区间里', () => {
    const random = vi.spyOn(Math, 'random')
    const seen = new Set<number>()
    for (const r of [0, 0.2, 0.4, 0.6, 0.8, 0.999999]) {
      random.mockReturnValue(r)
      const n = randInt(1.2, 2.8)
      expect([1, 2]).toContain(n) // 不会摇出 3.2 这种超过上界的数
      seen.add(n)
    }
    expect([...seen].sort()).toEqual([1, 2])
    // 整数端点是闭区间，写反了也一样
    random.mockReturnValue(0)
    expect(randInt(5, 9)).toBe(5)
    expect(randInt(9, 5)).toBe(5)
    random.mockReturnValue(0.999999)
    expect(randInt(5, 9)).toBe(9)
  })
})

describe('轮盘的纯函数', () => {
  const wheel = Array.from({ length: 37 }, (_, n) => n)

  it('colorOf：0 是绿，18 个红号，其余 18 个是黑；37 个号每个都有颜色', () => {
    expect(colorOf(0)).toBe('g')
    expect(wheel.filter((n) => colorOf(n) === 'r')).toEqual([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36])
    const black = wheel.filter((n) => colorOf(n) === 'b')
    expect(black).toEqual([2, 4, 6, 8, 10, 11, 13, 15, 17, 20, 22, 24, 26, 28, 29, 31, 33, 35])
    expect(wheel.filter((n) => colorOf(n) === 'g')).toEqual([0])
  })

  it('presetBets：最低下注的 1 / 5 / 10 倍，去掉超过最高下注的；最高比最低还小就一个不剩', () => {
    expect(presetBets(cfg)).toEqual([100, 500, 1000])
    expect(presetBets({ ...cfg, roulette_max_bet: 1000 })).toEqual([100, 500, 1000])
    expect(presetBets({ ...cfg, roulette_max_bet: 300 })).toEqual([100])
    expect(presetBets({ ...cfg, roulette_max_bet: 100 })).toEqual([100])
    expect(presetBets({ ...cfg, roulette_max_bet: 99 })).toEqual([])
    expect(presetBets({ ...cfg, roulette_min_bet: 50, roulette_max_bet: 5000 })).toEqual([50, 250, 500])
  })

  it('parseBet：金额和颜色先后随意，颜色认中英文、不分大小写；别的都不认', () => {
    expect(parseBet(['500'])).toEqual({ amount: 500 })
    expect(parseBet(['500', '红'])).toEqual({ amount: 500, color: 'r' })
    expect(parseBet(['red', '500'])).toEqual({ amount: 500, color: 'r' })
    expect(parseBet(['500', 'BLACK'])).toEqual({ amount: 500, color: 'b' })
    expect(parseBet(['Green', '500'])).toEqual({ amount: 500, color: 'g' })
    for (const bad of [[], ['红'], ['500', '紫'], ['0', '红'], ['-5'], ['5.5'], ['500', '600'], ['红', '黑', '500'], ['abc']]) {
      expect(parseBet(bad), bad.join(' ') || '(空)').toBeUndefined()
    }
  })

  it('parseRound：颜色码:金额:过期时刻:发起人:群，缺一段、多一段、哪一段不对都不认', () => {
    expect(parseRound('r:500:1760000000000:oABC:group')).toEqual({ color: 'r', bet: 500, expireAt: 1760000000000, owner: 'oABC', groupId: 'group' })
    expect(parseRound('g:100:1:x:g')).toEqual({ color: 'g', bet: 100, expireAt: 1, owner: 'x', groupId: 'g' })
    for (const bad of ['', 'r', 'r:500:1:a', 'r:500:1:a:b:c', 'x:500:1:a:b', 'r:0:1:a:b', 'r:500:abc:a:b', 'r:500:0:a:b', 'r:500:1::b', 'r:500:1:a:', 'r:5.5:1:a:b']) {
      expect(parseRound(bad), JSON.stringify(bad)).toBeUndefined()
    }
  })
})

describe('读玩家行', () => {
  it('旧版单独记在 data.bank.balance 的存款，读出来并进余额，其余银行数据保留', () => {
    const bank = { balance: 400, level: 2, limit: 1250, upgradePrice: 120, interestAt: WED - 10 * HOUR, accrued: 3 }
    const row: PlayerRow = { user_id: 'old', season: 1, ver: 3, nickname: '老王', currency: 500, value: 120, master: '', data: JSON.stringify({ bank }) }
    const p = toPlayer(row, 'old', 1, cfg)
    expect(p.currency).toBe(900)
    // 这笔存款从上次结算起一直在手里，按它接着算
    expect(p.data.bank).toEqual({ level: 2, limit: 1250, upgradePrice: 120, interestAt: WED - 10 * HOUR, accrued: 3, interestBase: 400 })
    // 旧一期的行照样按刚重置过算：存款不会带过重置
    expect(toPlayer(row, 'old', 2, cfg)).toMatchObject({ currency: 0, data: {} })
  })

  it('坏掉的 data 当成空的，下次写回重新写好', () => {
    const row: PlayerRow = { user_id: 'x', season: 1, ver: 1, nickname: '', currency: 5, value: 100, master: '', data: '{bad json' }
    expect(toPlayer(row, 'x', 1, cfg).data).toEqual({})
    expect(toPlayer({ ...row, data: 'null' }, 'x', 1, cfg).data).toEqual({})
  })
})

describe('savePlayers', () => {
  it('没有的行直接插入，有的行更新，一条语句写多个人', async () => {
    const g = await group()
    const ps = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    ps.get('a')!.currency = 10
    ps.get('b')!.currency = 20
    expect(await savePlayers(db, G, g, [...ps.values()], WED)).toBe(true)
    const again = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    expect(again.get('a')!.currency).toBe(10)
    expect(again.get('b')!.ver).toBe(1)

    again.get('a')!.currency = 11
    again.get('b')!.currency = 21
    expect(await savePlayers(db, G, g, [...again.values()], WED)).toBe(true)
    const third = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    // 两行都写进去了：前一行写完不会让后一行的版本校验失败
    expect(third.get('a')!.currency).toBe(11)
    expect(third.get('b')!.currency).toBe(21)
  })

  it('读完之后有人改过其中一行，整条一行都不写', async () => {
    const g = await group()
    const first = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    await savePlayers(db, G, g, [...first.values()], WED)

    const mine = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    const theirs = await loadPlayers(db, G, ['b'], g.season, cfg)
    theirs.get('b')!.currency = 999
    await savePlayers(db, G, g, [theirs.get('b')!], WED)

    mine.get('a')!.currency = 1
    mine.get('b')!.currency = 1
    expect(await savePlayers(db, G, g, [...mine.values()], WED)).toBe(false)
    const now = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    expect(now.get('a')!.currency).toBe(0)
    expect(now.get('b')!.currency).toBe(999)
  })

  it('别人先插入了本来没有的行，也算冲突', async () => {
    const g = await group()
    const mine = await loadPlayers(db, G, ['a'], g.season, cfg)
    const theirs = await loadPlayers(db, G, ['a'], g.season, cfg)
    theirs.get('a')!.currency = 5
    await savePlayers(db, G, g, [theirs.get('a')!], WED)
    mine.get('a')!.currency = 7
    expect(await savePlayers(db, G, g, [mine.get('a')!], WED)).toBe(false)
  })

  it('超过一条语句的人数时分批写', async () => {
    const g = await group()
    const ids = Array.from({ length: 30 }, (_, i) => `u${i}`)
    const ps = await loadPlayers(db, G, ids, g.season, cfg)
    for (const p of ps.values()) p.currency = 3
    expect(await savePlayers(db, G, g, [...ps.values()], WED)).toBe(true)
    const rows = db.sqlite.prepare('SELECT COUNT(*) AS n FROM p_slavemarket_players WHERE currency = 3').get() as { n: number }
    expect(rows.n).toBe(30)
  })

  it('同一批写同一个人直接报错，不悄悄覆盖', async () => {
    const g = await group()
    const p = (await loadPlayers(db, G, ['dup'], g.season, cfg)).get('dup')!
    await expect(savePlayers(db, G, g, [p, { ...p }], WED)).rejects.toThrow(/Duplicate player/)
  })
})

describe('贫困线', () => {
  const p = (id: string, value: number, currency = 0) => ({ id, value, currency, master: '', directCount: 0 })
  const names = (s: Set<string>) => [...s].sort()

  it('排除恰好等于新人实时身价的人，高于该值的人也可能垫底', () => {
    const one = { ...cfg, poverty_count: 1 }
    expect(poorOf([p('a', 100), p('b', 90, 500)], one).size).toBe(0)
    expect(names(poorOf([p('a', 100), p('b', 100, 1000), p('c', 100, 1500)], one))).toEqual(['b'])
  })

  it('不足 N 个非默认价玩家时全算', () => {
    expect(names(poorOf([p('a', 95), p('b', 80), p('c', 100), p('d', 120)], cfg))).toEqual(['a', 'b', 'd'])
  })

  it('取实际身价最低的 N 个定门槛，和末位并列的都算', () => {
    const players = [p('a', 100), p('b', 70), p('c', 50), p('d', 80), p('e', 60), p('f', 40, 1500), p('g', 120)]
    expect(names(poorOf(players, cfg))).toEqual(['b', 'c', 'e', 'f'])
  })

  it('poverty_count = 0 关闭', () => {
    expect(poorOf([p('a', 1), p('b', 2)], { ...cfg, poverty_count: 0 }).size).toBe(0)
  })

  it('loadPoor 只看本期，旧版单列的存款也计入实时身价', async () => {
    const g = await group()
    const active = { ...cfg, poverty_count: 1 }
    const ps = await loadPlayers(db, G, ['a', 'b', 'c'], g.season, active)
    ps.get('b')!.value = 110
    ps.get('c')!.value = 95
    await savePlayers(db, G, g, [...ps.values()], WED)
    const before = await loadPoor(db, G, g.season, active)
    expect([...before.values()].filter((w) => w.isPoor).map((w) => w.id)).toEqual(['c'])
    expect(before.get('b')).toEqual({ id: 'b', ver: 1, directCount: 0, isPoor: false })
    db.sqlite.prepare('UPDATE p_slavemarket_players SET data = ? WHERE group_id = ? AND user_id = ?').run(JSON.stringify({ bank: { balance: 1500 } }), G, 'c')
    const after = await loadPoor(db, G, g.season, active)
    expect([...after.values()].filter((w) => w.isPoor).map((w) => w.id)).toEqual(['b'])
    expect((await loadPoor(db, G, g.season + 1, active)).size).toBe(0)
    expect((await loadPoor(db, G, g.season, { ...active, poverty_count: 0 })).size).toBe(0)
  })
})

describe('群奖池结算 prizeOf', () => {
  /** 一期结束时的身价榜（已按身价排好） */
  const board = (...top: Array<[string, number]>): Board => ({
    season: 1,
    startedAt: WED,
    endedAt: WED + 7 * DAY,
    playerCount: top.length,
    currency: [],
    slaves: [],
    bank: [],
    prize: null,
    value: top.map(([id, n]) => ({ id, name: id.toUpperCase(), n })).sort((a, b) => b.n - a.n),
  })

  it('按身价榜前三 50 / 30 / 20 分，四舍五入的零头记在最后一个名额上', () => {
    expect(prizeOf(board(['a', 500], ['b', 300], ['c', 200], ['d', 100]), 1000, cfg)).toEqual({
      season: 1,
      total: 1000,
      winners: [
        { id: 'a', name: 'A', amount: 500, rank: 1 },
        { id: 'b', name: 'B', amount: 300, rank: 2 },
        { id: 'c', name: 'C', amount: 200, rank: 3 },
      ],
    })
    const odd = prizeOf(board(['a', 500], ['b', 300], ['c', 200]), 1000.07, cfg)
    expect(odd?.winners.map((w) => w.amount)).toEqual([500.04, 300.02, 200.01])
  })

  it('榜上不足三个人时，在有人头的名额之间分', () => {
    const two = prizeOf(board(['a', 500], ['b', 300]), 100, cfg)
    expect(two?.winners.map((w) => [w.rank, w.amount])).toEqual([
      [1, 62.5],
      [2, 37.5],
    ])
    expect(prizeOf(board(['a', 500]), 100, cfg)?.winners.map((w) => w.amount)).toEqual([100])
  })

  it('比例配成 0 的名额不占比例', () => {
    const off = { ...cfg, fund_payout_top1: 0, fund_payout_top2: 0.3, fund_payout_top3: 0.2 }
    expect(prizeOf(board(['a', 500], ['b', 300], ['c', 200]), 100, off)?.winners.map((w) => [w.rank, w.amount])).toEqual([
      [2, 60],
      [3, 40],
    ])
  })

  it('奖池是空的、榜上没人、或者比例全是 0，就没有奖金', () => {
    expect(prizeOf(board(['a', 500]), 0, cfg)).toBeNull()
    expect(prizeOf(board(), 100, cfg)).toBeNull()
    const zero = { ...cfg, fund_payout_top1: 0, fund_payout_top2: 0, fund_payout_top3: 0 }
    expect(prizeOf(board(['a', 500], ['b', 300]), 100, zero)).toBeNull()
  })
})

describe('群奖池', () => {
  /** 三个人的身价 500 / 300 / 200，奖池里放 `amount` */
  async function season(amount: number) {
    const g = await group()
    const ps = await loadPlayers(db, G, ['a', 'b', 'c'], g.season, cfg)
    ps.get('a')!.value = 500
    ps.get('b')!.value = 300
    ps.get('c')!.value = 200
    await savePlayers(db, G, g, [...ps.values()], WED)
    await addFund(db, G, amount)
    return [...ps.values()]
  }

  it('没入过池的群是 0；入池累加，读出来取整到分', async () => {
    expect(await fundAmount(db, G)).toBe(0)
    await addFund(db, G, 0.1)
    await addFund(db, G, 0.2)
    // 表里是浮点连加（0.1 + 0.2 = 0.30000000000000004）
    expect(await fundAmount(db, G)).toBe(0.3)
  })

  it('{pools} 只记金额：奖金名单不在这张表里', async () => {
    const cols = db.sqlite.prepare("SELECT name FROM pragma_table_info('p_slavemarket_pools')").all() as Array<{ name: string }>
    expect(cols.map((c) => c.name)).toEqual(['group_id', 'amount'])
  })

  it('从 0.1.x 升上来、还没建 {pools} 表：第一次碰到就地补建，命令照常', async () => {
    db.sqlite.exec('DROP TABLE p_slavemarket_pools')
    expect(await fundAmount(db, G)).toBe(0)
    await addFund(db, G, 10)
    expect(await fundAmount(db, G)).toBe(10)
    // 补建出来的表照常清理：这个群一个人都没有，奖池行被删掉
    expect(await prune(db, WED, 4)).toEqual({ players: 0, groups: 0, pools: 1 })
    expect(await fundAmount(db, G)).toBe(0)
  })

  it('换期时结算：写群那一行（期号 + 榜 + 奖金名单）和奖池那一行，玩家行不动', async () => {
    await season(1000)

    const written = db.rowsWritten
    const next = await loadSeason(db, G, WED + 7 * DAY, cfg)
    expect(db.rowsWritten - written).toBe(2)
    const prize: FundPrize = {
      season: 1,
      total: 1000,
      winners: [
        { id: 'a', name: '群友A', amount: 500, rank: 1 },
        { id: 'b', name: '群友B', amount: 300, rank: 2 },
        { id: 'c', name: '群友C', amount: 200, rank: 3 },
      ],
    }
    expect(next.advanced?.prize).toEqual(prize)
    // 名单只存一处：随榜写在群行里，运行时读的 state.board 就是这一份
    expect(next.state.board?.prize).toEqual(prize)
    expect(storedBoard()?.prize).toEqual(prize)
    expect(next.advanced?.playerCount).toBe(3)
    expect(await fundAmount(db, G)).toBe(0)
  })

  it('只扣掉这次分出去的数，不清零：读到写之间进池的税留给下一期', async () => {
    await season(1000)
    // 群行还没写进去的空档里，又有一笔税进了池
    const realRun = db.run.bind(db)
    let injected = false
    db.run = async (sql, ...params) => {
      if (!injected && sql.includes('UPDATE {groups} SET season = season + 1')) {
        injected = true
        await addFund(db, G, 7)
      }
      return realRun(sql, ...params)
    }
    const next = await loadSeason(db, G, WED + 7 * DAY, cfg)
    expect(next.advanced?.prize?.total).toBe(1000)
    expect(await fundAmount(db, G)).toBe(7)
  })

  it('没抢到换期（别的 isolate 先换了）：群行没写进去就不碰奖池，同一笔钱不会发两遍', async () => {
    await season(1000)
    const realRun = db.run.bind(db)
    db.run = async (sql, ...params) => (sql.includes('UPDATE {groups} SET season = season + 1') ? { changes: 0 } : realRun(sql, ...params))
    expect((await loadSeason(db, G, WED + 7 * DAY, cfg)).advanced).toBeNull()
    expect(await fundAmount(db, G)).toBe(1000)
    expect(storedBoard()).toBeNull()
  })

  it('奖池空着换期：没有奖金、不碰奖池那一行；上一期的名单随榜整体覆盖成 null', async () => {
    await season(100)
    const first = await loadSeason(db, G, WED + 7 * DAY, cfg)
    expect(first.advanced?.prize?.winners.map((w) => w.id)).toEqual(['a', 'b', 'c'])
    expect(first.state.board?.prize).toEqual(first.advanced?.prize)

    // 第二期没人往池里放钱：只写群那一行
    const written = db.rowsWritten
    const second = await loadSeason(db, G, WED + 14 * DAY, cfg)
    expect(second.advanced?.prize).toBeNull()
    expect(db.rowsWritten - written).toBe(1)
    expect(second.state.board).toMatchObject({ season: 2, prize: null })
    expect(storedBoard()?.prize).toBeNull()
    expect(await fundAmount(db, G)).toBe(0)
  })

  it('榜上同身价按 openid 排，和市场一个口径：并列时拿到奖金的就是市场里排前面的人', async () => {
    const g = await group()
    // 'Zed' 的字节序排在 'alice' 前面，按 openid 排在后面：只靠读出来的行序排不对
    const ps = await loadPlayers(db, G, ['dave', 'Zed', 'alice', 'Bob'], g.season, cfg)
    await savePlayers(db, G, g, [...ps.values()], WED)
    await addFund(db, G, 90)

    const board = (await loadSeason(db, G, WED + 7 * DAY, cfg)).advanced!
    const order = board.value.map((e) => e.id)
    expect(order).toEqual(['alice', 'Bob', 'dave', 'Zed'])
    expect(order).toEqual(marketOrder([...ps.values()]).map((p) => p.id))
    expect(board.prize?.winners.map((w) => [w.id, w.amount])).toEqual([
      ['alice', 45],
      ['Bob', 27],
      ['dave', 18],
    ])
    // 金币榜、信用等级榜也是同一个顺序
    expect(board.currency.map((e) => e.id)).toEqual(order)
    expect(board.bank.map((e) => e.id)).toEqual(order)
  })
})

describe('每周重置', () => {
  it('跨周后第一次读换期，玩家行一行不动，旧数据按刚重置过算', async () => {
    const g = await group()
    const ps = await loadPlayers(db, G, ['a'], g.season, cfg)
    ps.get('a')!.currency = 500
    ps.get('a')!.nickname = '小明'
    await savePlayers(db, G, g, [ps.get('a')!], WED)

    const written = db.rowsWritten
    const next = await loadSeason(db, G, WED + 7 * DAY, cfg)
    expect(next.advanced?.currency[0]).toMatchObject({ id: 'a', name: '小明', n: 500 })
    expect(next.state.season).toBe(2)
    // 只写了群那一行（奖池是空的，不用动）
    expect(db.rowsWritten - written).toBe(1)

    const after = await loadPlayers(db, G, ['a'], next.state.season, cfg)
    expect(after.get('a')!.currency).toBe(0)
    expect(after.get('a')!.nickname).toBe('小明')

    // 同一周里再读不会再换
    expect((await loadSeason(db, G, WED + 7 * DAY + 1000, cfg)).advanced).toBeNull()
  })

  it('关掉每周重置就不换期', async () => {
    const g = await group()
    await savePlayers(db, G, g, [...(await loadPlayers(db, G, ['a'], g.season, cfg)).values()], WED)
    const off = { ...cfg, weekly_reset_enabled: false }
    expect((await loadSeason(db, G, WED + 14 * DAY, off)).state.season).toBe(1)
  })

  it('手动重置只认当前期号，按钮点第二次不会再清一遍', async () => {
    const g = await group()
    await savePlayers(db, G, g, [...(await loadPlayers(db, G, ['a'], g.season, cfg)).values()], WED)
    expect(await manualReset(db, G, 1, WED, cfg)).not.toBeNull()
    expect(await manualReset(db, G, 1, WED, cfg)).toBeNull()
    expect((await group()).season).toBe(2)
  })

  it('手动重置和自动换期走同一条结算：奖池分给身价榜前三', async () => {
    const g = await group()
    const ps = await loadPlayers(db, G, ['a', 'b'], g.season, cfg)
    ps.get('a')!.value = 500
    ps.get('b')!.value = 300
    await savePlayers(db, G, g, [...ps.values()], WED)
    await addFund(db, G, 100)
    expect((await manualReset(db, G, 1, WED + HOUR, cfg))?.prize?.winners.map((w) => w.amount)).toEqual([62.5, 37.5])
    expect(storedBoard()?.prize?.total).toBe(100)
    expect(await fundAmount(db, G)).toBe(0)
  })
})

describe('清理', () => {
  it('删掉几周没写过的人，以及已经没人的群（连它的奖池）；还有人的群奖池不动', async () => {
    const old = WED - 6 * 7 * DAY
    const g1 = (await loadSeason(db, 'OLD', old, cfg)).state
    await savePlayers(db, 'OLD', g1, [...(await loadPlayers(db, 'OLD', ['x'], g1.season, cfg)).values()], old)
    await addFund(db, 'OLD', 10)
    const g2 = await group()
    await savePlayers(db, G, g2, [...(await loadPlayers(db, G, ['a'], g2.season, cfg)).values()], WED)
    await addFund(db, G, 10)

    expect(await prune(db, WED, 4)).toEqual({ players: 1, groups: 1, pools: 1 })
    expect(await prune(db, WED, 4)).toEqual({ players: 0, groups: 0, pools: 0 })
    expect((await loadPlayers(db, G, ['a'], 1, cfg)).get('a')!.ver).toBe(1)
    expect(await fundAmount(db, 'OLD')).toBe(0)
    expect(await fundAmount(db, G)).toBe(10)
  })

  it('退群放掉他的奴隶', async () => {
    const g = await group()
    const ps = await loadPlayers(db, G, ['m', 's'], g.season, cfg)
    ps.get('s')!.master = 'm'
    await savePlayers(db, G, g, [...ps.values()], WED)
    await removeMember(db, G, 'm')
    const after = await loadPlayers(db, G, ['m', 's'], g.season, cfg)
    expect(after.get('s')!.master).toBe('')
    expect(after.get('m')!.ver).toBe(0)
  })
})
