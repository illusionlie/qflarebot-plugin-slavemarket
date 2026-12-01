import type { Config } from './config.js'

const HOUR = 3600 * 1000

/**
 * 银行账户：上游的 userData.bank。金币就是银行余额（Player.currency），这里只记额度和计息，
 * 不再有单独的存款——上游的「现金 / 存款」两套余额，存取全靠手动，没存进去的钱一分利息没有
 */
export interface Bank {
  level: number
  /** 计息额度：余额里最多这么多钱生息，超出部分不计息（不限制持有） */
  limit: number
  upgradePrice: number
  /** 从这个时刻起按整小时计息 */
  interestAt: number
  /**
   * 上次结算时的计息基数 = min(余额, limit)。余额每次变动都会走写回并重新快照（见 touchBank），
   * 所以它就是「这一段手里真正持有的计息余额」，不是结算那一刻的余额
   */
  interestBase: number
  /** 已经结出来、还没领的利息 */
  accrued: number
}

/** 不需要拿来查询、排序的字段都放这一个 JSON 里：一行只算一次写入 */
export interface PlayerData {
  /** 下次能打工的时刻（上游 lastWorkingTime 存的就是下次可用时间） */
  workAt?: number
  purchaseAt?: number
  robAt?: number
  buyBackAt?: number
  buyBackTimes?: number
  /** buyBackTimes 是哪个自然周的 */
  buyBackWeek?: number
  /** 作为奴隶上次被训练 */
  trainedAt?: number
  /** 作为主人上次决斗 */
  battleAt?: number
  /** 作为主人上次参加排位赛 */
  rankingAt?: number
  /** 上次结算轮盘的时刻，用当前配置算冷却 */
  rouletteAt?: number
  /** 已结算轮盘菜单的最大过期时刻：同一张或更早签发的菜单都不能再开 */
  rouletteRound?: number
  /** 被现在的主人买下的时刻，「我的奴隶」按它排序，序号才稳定 */
  boughtAt?: number
  /** 领过哪一期结束时的群奖池奖金（FundPrize.season），同一期只发一次 */
  prizeClaimed?: number
  bank?: Bank
  /** 作为奴隶的排位分 */
  rank?: { score: number; matches: number }
  battle?: { wins: number; losses: number }
}

export interface Player {
  id: string
  nickname: string
  currency: number
  value: number
  /** 主人的 openid，没有为空串 */
  master: string
  data: PlayerData
  /** 数据库里这一行的版本号，没有这一行为 0；写入时拿它判断中途有没有被别人改过 */
  ver: number
  /** 是否在本期有存档；旧期或未写入的玩家不参与本期身价排名 */
  isCurrent: boolean
  /** 估值读取时统计的本期直属人数，不写入数据库。 */
  directCount: number
}

/** 数据库里的一行 */
export interface PlayerRow {
  user_id: string
  season: number
  ver: number
  nickname: string
  currency: number
  value: number
  master: string
  data: string
}

export function freshPlayer(id: string, cfg: Config, nickname = '', ver = 0): Player {
  return { id, nickname, currency: 0, value: cfg.reset_base_value, master: '', data: {}, ver, isCurrent: false, directCount: 0 }
}

/**
 * 行 → 当前这一期的玩家。每周重置不改任何玩家行：行上记着自己是第几期的，
 * 读到旧一期的就当成刚重置过，等这个人下次真有写入时顺手覆盖掉。轮盘防重放水位不是游戏进度：
 * 重置后 60 秒内还能收到旧菜单的回调，因此不能把已开过的菜单重新放行
 */
export function toPlayer(row: PlayerRow | null | undefined, id: string, season: number, cfg: Config): Player {
  if (!row) return freshPlayer(id, cfg)
  let data: PlayerData = {}
  try {
    const parsed = JSON.parse(row.data) as PlayerData | null
    if (parsed && typeof parsed === 'object') data = parsed
  } catch {
    // 坏数据当成空的，下次写入会重新写好
  }
  if (row.season !== season) {
    const fresh = freshPlayer(id, cfg, cfg.reset_keep_nickname ? row.nickname : '', row.ver)
    const round = data.rouletteRound
    if (round !== undefined && Number.isSafeInteger(round) && round > 0) fresh.data.rouletteRound = round
    return fresh
  }
  let currency = row.currency
  // 旧版把存款单独记在 data.bank.balance：读到就并进余额，字段删掉。不为此单独写库，下次写回时自然落盘
  const bank = data.bank as (Partial<Bank> & { balance?: number }) | undefined
  if (bank) {
    if (typeof bank.balance === 'number') {
      currency = round2(currency + bank.balance)
      // 旧版没有计息基数：这笔存款从上次结算起一直在手里，按它接着算，这一段的利息不断档
      bank.interestBase = Math.max(0, Math.min(bank.balance, bank.limit ?? 0))
      delete bank.balance
    }
    if (typeof bank.interestBase !== 'number') bank.interestBase = 0
  }
  return { id, nickname: row.nickname, currency, value: row.value, master: row.master, data, ver: row.ver, isCurrent: true, directCount: 0 }
}

/** 上游的 formatCurrency：保留两位小数 */
export function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** 身价的下限：掉到 min_value 就不再掉 */
export function clampValue(v: number, cfg: Config): number {
  return Math.max(cfg.min_value, round2(v))
}

export function directValueEnabled(cfg: Config): boolean {
  return cfg.direct_slave_value_bonus > 0 && cfg.direct_slave_value_cap > 0
}

/** 余额和当期主仆关系只影响实时身价，不写回基础身价。 */
export function liveValue(p: Pick<Player, 'value' | 'currency' | 'master' | 'directCount'>, cfg: Config): number {
  const { balance_value_threshold: threshold, balance_value_slope: slope, balance_value_cap: cap } = cfg
  const delta = (p.currency - threshold) * slope
  const adjustment = slope > 0 && cap > 0 && !Number.isNaN(delta) ? Math.max(-cap, Math.min(cap, delta)) : 0
  const penalty = p.master && cfg.master_value_penalty > 0 ? cfg.master_value_penalty : 0
  const bonus = directValueEnabled(cfg) ? Math.min(p.directCount * cfg.direct_slave_value_bonus, cfg.direct_slave_value_cap) : 0
  return clampValue(p.value + adjustment - penalty + bonus, cfg)
}

export function defaultLiveValue(cfg: Config): number {
  return liveValue({ value: cfg.reset_base_value, currency: 0, master: '', directCount: 0 }, cfg)
}

export function nameOf(p: Pick<Player, 'id' | 'nickname'>): string {
  return p.nickname || `群友${p.id.slice(-4).toUpperCase()}`
}

export function bankOf(p: Player, cfg: Config, now: number): Bank {
  return (
    p.data.bank ?? {
      level: cfg.bank_initial_level,
      limit: cfg.bank_initial_limit,
      upgradePrice: cfg.bank_initial_upgrade_price,
      interestAt: now,
      interestBase: 0,
      accrued: 0,
    }
  )
}

/**
 * 把满整小时的利息结出来加进 accrued，并把计息起点往后挪。
 * 按基数快照（interestBase）算，不按现在的余额：余额每次变动都会走 touchBank 重新快照，
 * 所以不会出现上游那种「先存 1 块、等一天再存 1 万，领到 1 万一整天的利息」
 */
export function settleInterest(bank: Bank, cfg: Config, now: number): void {
  const hours = Math.floor((now - bank.interestAt) / HOUR)
  // interestAt 坏掉时 hours 是 NaN：不能让它把 accrued、interestAt 一起带坏，往后每次写回都带着 NaN
  if (!(hours >= 1)) return
  const effective = Math.min(hours, cfg.bank_max_interest_hours)
  bank.accrued = round2(bank.accrued + round2(bank.interestBase * cfg.bank_interest_rate * effective))
  bank.interestAt = hours > cfg.bank_max_interest_hours ? now : bank.interestAt + hours * HOUR
}

/** 现在结算能领多少（不改 bank 本身） */
export function pendingInterest(bank: Bank, cfg: Config, now: number): number {
  const copy = { ...bank }
  settleInterest(copy, cfg, now)
  return copy.accrued
}

/** 防盗率：信用等级越高，被抢时越少 */
export function protectOf(bank: Bank, cfg: Config): number {
  return Math.min(cfg.bank_protect_max, bank.level * cfg.bank_protect_per_level)
}

/**
 * 写回前调用：先把上一段的利息结掉，再按现在的余额重新快照计息基数。
 * 调用方算完（余额已经改好）再调，快下来的才是接下来这一段真正持有的计息余额
 */
export function touchBank(p: Player, cfg: Config, now: number): void {
  const bank = bankOf(p, cfg, now)
  settleInterest(bank, cfg, now)
  bank.interestBase = Math.max(0, Math.min(p.currency, bank.limit))
  p.data.bank = bank
}

export type Tier = '青铜' | '白银' | '黄金' | '铂金' | '钻石'

export const INITIAL_RANK_SCORE = 1000

/** 段位按分数现算，不存：上游初始 1000 分却存成「青铜」，与它自己的段位表对不上 */
export function tierOf(score: number): Tier {
  if (score < 1000) return '青铜'
  if (score < 1400) return '白银'
  if (score < 1800) return '黄金'
  if (score < 2200) return '铂金'
  return '钻石'
}

export function tierBonus(tier: Tier, cfg: Config): number {
  switch (tier) {
    case '青铜':
      return cfg.ranking_tier_bonus_bronze
    case '白银':
      return cfg.ranking_tier_bonus_silver
    case '黄金':
      return cfg.ranking_tier_bonus_gold
    case '铂金':
      return cfg.ranking_tier_bonus_platinum
    case '钻石':
      return cfg.ranking_tier_bonus_diamond
  }
}

/** lodash.random(a, b)：闭区间整数。端点带了小数时先取整，不然 randInt(1.2, 2.8) 会摇出超过上界的数 */
export function randInt(a: number, b: number): number {
  const lo = Math.floor(Math.min(a, b))
  const hi = Math.floor(Math.max(a, b))
  return lo + Math.floor(Math.random() * (hi - lo + 1))
}

export function sample<T>(list: readonly T[]): T {
  return list[Math.floor(Math.random() * list.length)]!
}
