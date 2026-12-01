import type { ScopedDB } from '@qqbot/sdk'
import type { Config } from './config.js'
import { type Player, type PlayerData, type PlayerRow, bankOf, defaultLiveValue, liveValue, nameOf, round2, toPlayer } from './model.js'
import { CALENDAR_WEEK, type WeekBoundary, weekIndex } from './time.js'

/**
 * 一共三张表，都只有主键、没有二级索引（WITHOUT ROWID），写一行就只算一行：
 *
 * - {players}：每群每人一行，不按期分行。每周重置不动它，见 model.ts 的 toPlayer；
 *   active_week 是最后一次写入的自然周，清理长期不玩的人用
 * - {groups}：每群一行，记当前第几期、这一期属于第几周，以及上一期的排行榜（每次覆盖写）
 * - {pools}：每群一行，只记群奖池当前有多少钱。换期时算出的奖金名单不在这张表里：
 *   它随上一期的榜存在 {groups}.board，和新期号在同一条语句里落库、每次换期整体覆盖
 *
 * 所有查询都按主键前缀扫本群的行，只花读额度。
 */
/** 单独拎出来：initSchema 建一次，老版本机器人上第一次用到时还能补建（见 withPools） */
const POOLS_DDL = `CREATE TABLE IF NOT EXISTS {pools} (
      group_id TEXT PRIMARY KEY,
      amount REAL NOT NULL
    ) WITHOUT ROWID;`

export async function initSchema(db: ScopedDB): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS {players} (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      season INTEGER NOT NULL,
      active_week INTEGER NOT NULL,
      ver INTEGER NOT NULL,
      nickname TEXT NOT NULL,
      currency REAL NOT NULL,
      value REAL NOT NULL,
      master TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (group_id, user_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS {groups} (
      group_id TEXT PRIMARY KEY,
      season INTEGER NOT NULL,
      week INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      board TEXT
    ) WITHOUT ROWID;

    ${POOLS_DDL}
  `)
}

export function resetBoundary(cfg: Config): WeekBoundary {
  return { day: cfg.reset_day, hour: cfg.reset_hour, minute: cfg.reset_minute }
}

// ─── 排行榜快照 ──────────────────────────────────────────────────────────────

export interface BoardEntry {
  id: string
  name: string
  n: number
}

/** 信用等级榜：没有存款概念了，只比等级 */
export interface BankEntry {
  id: string
  name: string
  level: number
}

/** 一期结束时的四个榜，存在 {groups}.board，只留最近一期 */
export interface Board {
  /** 哪一期的榜 */
  season: number
  startedAt: number
  endedAt: number
  playerCount: number
  currency: BoardEntry[]
  value: BoardEntry[]
  slaves: BoardEntry[]
  bank: BankEntry[]
  /** 这一期结束时群奖池怎么分的；没得发就是 null */
  prize: FundPrize | null
}

const BOARD_SIZE = 15

async function buildBoard(db: ScopedDB, groupId: string, season: number, startedAt: number, now: number, cfg: Config): Promise<Board> {
  const players = await loadGroupPlayers(db, groupId, season, cfg, true)
  // 同分按 openid 排，身价榜与周奖使用同一份排名。
  const top = (key: (p: Player) => number): BoardEntry[] =>
    players
      .map((p) => ({ id: p.id, name: nameOf(p), n: key(p) }))
      .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id))
      .slice(0, BOARD_SIZE)
  const bank = players
    .map((p) => ({ id: p.id, name: nameOf(p), level: bankOf(p, cfg, now).level }))
    .sort((a, b) => b.level - a.level || a.id.localeCompare(b.id))
    .slice(0, BOARD_SIZE)
  return {
    season,
    startedAt,
    endedAt: now,
    playerCount: players.length,
    currency: top((p) => p.currency),
    value: top((p) => liveValue(p, cfg)),
    slaves: top((p) => p.directCount).filter((e) => e.n > 0),
    bank,
    prize: null,
  }
}

// ─── 群奖池 ──────────────────────────────────────────────────────────────────

export interface PrizeWinner {
  id: string
  name: string
  amount: number
  /** 身价榜上的名次 */
  rank: number
}

/**
 * 一期结束时群奖池怎么分的。只存一处：随榜写在 {groups}.board 里。它和新期号在同一条语句里落库、
 * 每次换期整体覆盖，所以不可能残留更早一期的名单——不然隔一期的旧获奖者过了重置、看不到「领过」的标记，能再领一遍。
 * /领取利息 按它发（commands/bank.ts）
 */
export interface FundPrize {
  /** 结束的那一期 */
  season: number
  total: number
  winners: PrizeWinner[]
}

interface Slot {
  rate: number
  entry: BoardEntry
  rank: number
}

/**
 * 把奖池分给身价榜前几名（fund_payout_top1 / top2 / top3）。只在有人的名额之间归一化（榜上不够三个人时，
 * 空着的名额不占比例），整池分完；四舍五入的零头记在最后一个名额上，分出去的加起来正好是奖池。
 * 奖池是空的、或者一个能发的名额都没有就返回 null
 */
export function prizeOf(board: Board, amount: number, cfg: Config): FundPrize | null {
  const rates = [cfg.fund_payout_top1, cfg.fund_payout_top2, cfg.fund_payout_top3]
  const slots: Slot[] = []
  rates.forEach((rate, i) => {
    const entry = board.value[i]
    if (rate > 0 && entry) slots.push({ rate, entry, rank: i + 1 })
  })
  if (!(amount > 0) || !slots.length) return null
  const total = slots.reduce((s, x) => s + x.rate, 0)
  let paid = 0
  const winners = slots.map((s, i) => {
    const share = i === slots.length - 1 ? Math.max(0, round2(amount - paid)) : round2((amount * s.rate) / total)
    paid = round2(paid + share)
    return { id: s.entry.id, name: s.entry.name, amount: share, rank: s.rank }
  })
  return { season: board.season, total: round2(amount), winners }
}

/**
 * v0.7.0 以前的机器人升级插件后不重跑 onInstall（框架 d143732 才改成按版本跑），从 0.1.x 升上来的部署里 {pools}
 * 还没建。换期要读奖池，不处理的话每条命令都会在 loadSeason 上报错，整个插件废掉。
 * 所以碰奖池的语句第一次撞上 no such table 就地补建一次再重来；别的错误（D1 抖动之类）照常抛出去
 */
async function withPools<T>(db: ScopedDB, op: () => Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (err) {
    if (!/no such table/i.test(err instanceof Error ? err.message : String(err))) throw err
    await db.exec(POOLS_DDL)
    return op()
  }
}

/** 群奖池现在有多少钱。表里是浮点连加（0.1 + 0.2 那种尾巴），读出来取整到分 */
export function fundAmount(db: ScopedDB, groupId: string): Promise<number> {
  return withPools(db, async () => {
    const row = await db.first<{ amount: number }>('SELECT amount FROM {pools} WHERE group_id = ?;', groupId)
    return row ? round2(row.amount) : 0
  })
}

/** 一笔钱进群奖池：没有行就建 */
export function addFund(db: ScopedDB, groupId: string, amount: number): Promise<void> {
  return withPools(db, async () => {
    await db.run(
      'INSERT INTO {pools} (group_id, amount) VALUES (?, ?) ON CONFLICT (group_id) DO UPDATE SET amount = amount + excluded.amount;',
      groupId,
      amount,
    )
  })
}

// ─── 贫困线 ──────────────────────────────────────────────────────────────────

/**
 * 贫困线：排除默认实时身价后取本期倒数 n 位，和第 n 名并列的都算。
 * 市场已加载全群玩家，可以直接用其中的本期玩家算，不用再查一次。
 */
export function poorOf(
  players: (Pick<Player, 'id' | 'value' | 'currency' | 'master' | 'directCount'> & { data?: PlayerData })[],
  cfg: Config,
): Set<string> {
  if (cfg.poverty_count <= 0) return new Set()
  const initial = defaultLiveValue(cfg)
  const ranked = players
    .map((p) => ({ id: p.id, value: liveValue(p, cfg) }))
    .filter((p) => p.value !== initial)
    .sort((a, b) => a.value - b.value || a.id.localeCompare(b.id))
  const edge = ranked[Math.min(cfg.poverty_count, ranked.length) - 1]
  if (!edge) return new Set()
  return new Set(ranked.filter((p) => p.value <= edge.value).map((p) => p.id))
}

export interface PovertyWitness extends Pick<Player, 'id' | 'ver' | 'directCount'> {
  isPoor: boolean
}

/** 同时保留贫困与非贫困的快照：点读的版本或计数变化时，缓存的判断不能继续用。 */
export async function loadPoor(db: ScopedDB, groupId: string, season: number, cfg: Config): Promise<Map<string, PovertyWitness>> {
  if (cfg.poverty_count <= 0) return new Map()
  const players = await loadGroupPlayers(db, groupId, season, cfg, true)
  const poor = poorOf(players, cfg)
  return new Map(players.map(({ id, ver, directCount }) => [id, { id, ver, directCount, isPoor: poor.has(id) }]))
}

// ─── 群与期 ──────────────────────────────────────────────────────────────────

export interface GroupState {
  season: number
  /** 这一期属于第几周（按重置时刻切的周） */
  week: number
  startedAt: number
  /** {groups} 里有没有这一行；没有时第一次写入前先补上 */
  exists: boolean
  board: Board | null
}

interface GroupRow {
  season: number
  week: number
  started_at: number
  board: string | null
}

function parseBoard(s: string | null): Board | null {
  if (!s) return null
  try {
    return JSON.parse(s) as Board
  } catch {
    return null
  }
}

async function readGroup(db: ScopedDB, groupId: string): Promise<GroupRow | null> {
  return db.first<GroupRow>('SELECT season, week, started_at, board FROM {groups} WHERE group_id = ?;', groupId)
}

function stateOf(row: GroupRow): GroupState {
  return { season: row.season, week: row.week, startedAt: row.started_at, exists: true, board: parseBoard(row.board) }
}

/**
 * 进入新的一期：把上一期的四个榜和群奖池的结算算好，和新期号一起写进群的那一行——每群每期只写这 1 行，
 * 玩家行一行不动；奖金名单随榜一起写进同一条语句。带 `season = 旧期号` 条件，几个 isolate 同时进来只有一个写得进去；
 * 奖池那一行也只在抢到换期时才动，不然两个 isolate 会把同一笔钱发两遍
 */
async function advance(
  db: ScopedDB,
  groupId: string,
  row: GroupRow,
  week: number,
  now: number,
  cfg: Config,
): Promise<{ state: GroupState; board: Board | null }> {
  const board = await buildBoard(db, groupId, row.season, row.started_at, now, cfg)
  const settled = prizeOf(board, await fundAmount(db, groupId), cfg)
  board.prize = settled
  const res = await db.run(
    'UPDATE {groups} SET season = season + 1, week = ?, started_at = ?, board = ? WHERE group_id = ? AND season = ?;',
    week,
    now,
    JSON.stringify(board),
    groupId,
    row.season,
  )
  if (res.changes > 0) {
    // 只扣掉这次分出去的数，不清零：读金额到写群行之间进池的税（旧期尾巴上的）留给下一期，不会凭空消失
    if (settled) {
      await db.run('UPDATE {pools} SET amount = MAX(0, amount - ?) WHERE group_id = ?;', settled.total, groupId)
    }
    return { state: { season: row.season + 1, week, startedAt: now, exists: true, board }, board }
  }
  // 别的 isolate 抢先换了期
  const fresh = await readGroup(db, groupId)
  return { state: fresh ? stateOf(fresh) : { season: row.season + 1, week, startedAt: now, exists: false, board: null }, board: null }
}

/**
 * 每条命令先看一眼本群在第几期（读 1 行）。到了重置时刻就换期，返回的 `advanced` 是刚结束那一期的榜，
 * 附在这条命令的回复里——走被动回复，不需要群主开主动消息权限
 */
export async function loadSeason(
  db: ScopedDB,
  groupId: string,
  now: number,
  cfg: Config,
): Promise<{ state: GroupState; advanced: Board | null }> {
  const week = weekIndex(now, resetBoundary(cfg))
  const row = await readGroup(db, groupId)
  if (!row) return { state: { season: 1, week, startedAt: now, exists: false, board: null }, advanced: null }
  if (cfg.weekly_reset_enabled && week > row.week) {
    const { state, board } = await advance(db, groupId, row, week, now, cfg)
    return { state, advanced: board }
  }
  return { state: stateOf(row), advanced: null }
}

/** 手动重置本群：同一条换期语句，周不变。`expectSeason` 不是当前期（按钮点晚了、别人已经重置过）就不动 */
export async function manualReset(
  db: ScopedDB,
  groupId: string,
  expectSeason: number,
  now: number,
  cfg: Config,
): Promise<Board | null> {
  const row = await readGroup(db, groupId)
  const week = weekIndex(now, resetBoundary(cfg))
  if (!row) {
    if (expectSeason !== 1) return null
    // 从没写过数据的群：先落一行，再按正常流程换期
    await ensureGroupRow(db, groupId, { season: 1, week, startedAt: now, exists: false, board: null })
    return manualReset(db, groupId, expectSeason, now, cfg)
  }
  if (row.season !== expectSeason) return null
  const { board } = await advance(db, groupId, row, row.week > week ? row.week : week, now, cfg)
  return board
}

async function ensureGroupRow(db: ScopedDB, groupId: string, state: GroupState): Promise<void> {
  await db.run(
    'INSERT OR IGNORE INTO {groups} (group_id, season, week, started_at) VALUES (?, ?, ?, ?);',
    groupId,
    state.season,
    state.week,
    state.startedAt,
  )
  state.exists = true
}

// ─── 玩家 ────────────────────────────────────────────────────────────────────

const PLAYER_COLUMNS = 'user_id, season, ver, nickname, currency, value, master, data'
const D1_PARAMETER_LIMIT = 100

type CountedPlayerRow = PlayerRow & { direct_count?: number | null }

/** ?1、?2 分别是群和期号；读取与写回校验共用同一统计口径。 */
function directCountSelect(masters: string): string {
  return `SELECT master AS owner_id, COUNT(*) AS direct_count FROM {players}
          WHERE group_id = ?1 AND season = ?2 AND master <> '' AND master IN (${masters})
          GROUP BY master`
}

export async function loadPlayers(
  db: ScopedDB,
  groupId: string,
  ids: string[],
  season: number,
  cfg: Config,
  withCounts = false,
): Promise<Map<string, Player>> {
  const unique = [...new Set(ids)]
  const out = new Map<string, Player>()
  const chunkSize = D1_PARAMETER_LIMIT - (withCounts ? 2 : 1)
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize)
    const placeholders = chunk.map((_, n) => (withCounts ? `?${n + 3}` : '?')).join(', ')
    const rows = withCounts
      // 同一条 SELECT 读玩家和计数；每批只扫一次本群从属关系，不为每个人单独扫。
      ? await db.all<CountedPlayerRow>(
          `WITH direct_counts AS (${directCountSelect(placeholders)})
           SELECT ${PLAYER_COLUMNS}, direct_count FROM {players} p LEFT JOIN direct_counts d ON d.owner_id = p.user_id
           WHERE p.group_id = ?1 AND p.user_id IN (${placeholders});`,
          groupId,
          season,
          ...chunk,
        )
      : await db.all<CountedPlayerRow>(
          `SELECT ${PLAYER_COLUMNS} FROM {players} WHERE group_id = ? AND user_id IN (${placeholders});`,
          groupId,
          ...chunk,
        )
    const byId = new Map(rows.map((r) => [r.user_id, r]))
    for (const id of chunk) {
      const row = byId.get(id)
      const p = toPlayer(row, id, season, cfg)
      if (withCounts && p.isCurrent) p.directCount = row?.direct_count ?? 0
      out.set(id, p)
    }
  }
  return out
}

/** 市场、金币榜和抢劫保留旧一期的玩家，按刚重置过算；身价榜与贫困线只看当期。 */
export async function loadGroupPlayers(db: ScopedDB, groupId: string, season: number, cfg: Config, currentOnly = false): Promise<Player[]> {
  const rows = currentOnly
    ? await db.all<PlayerRow>(`SELECT ${PLAYER_COLUMNS} FROM {players} WHERE group_id = ? AND season = ?;`, groupId, season)
    : await db.all<PlayerRow>(`SELECT ${PLAYER_COLUMNS} FROM {players} WHERE group_id = ? AND season > 0;`, groupId)
  const players = rows.map((r) => toPlayer(r, r.user_id, season, cfg))
  const counts = new Map<string, number>()
  for (const p of players) if (p.isCurrent && p.master) counts.set(p.master, (counts.get(p.master) ?? 0) + 1)
  for (const p of players) if (p.isCurrent) p.directCount = counts.get(p.id) ?? 0
  return players
}

/** 某人这一期的奴隶，按买下的先后排：序号就是「我的奴隶」里的编号 */
export async function loadSlaves(db: ScopedDB, groupId: string, masterId: string, season: number, cfg: Config, withCounts = false): Promise<Player[]> {
  const rows = await db.all<CountedPlayerRow>(
    withCounts
      ? `WITH roster AS MATERIALIZED (
           SELECT ${PLAYER_COLUMNS} FROM {players} WHERE group_id = ?1 AND season = ?2 AND master = ?3
         ), direct_counts AS (${directCountSelect('SELECT user_id FROM roster')})
         SELECT ${PLAYER_COLUMNS}, direct_count FROM roster r LEFT JOIN direct_counts d ON d.owner_id = r.user_id;`
      : `SELECT ${PLAYER_COLUMNS} FROM {players} WHERE group_id = ? AND season = ? AND master = ?;`,
    groupId,
    season,
    masterId,
  )
  return rows
    .map((r) => ({ ...toPlayer(r, r.user_id, season, cfg), directCount: r.direct_count ?? 0 }))
    .sort((a, b) => (a.data.boughtAt ?? 0) - (b.data.boughtAt ?? 0) || a.id.localeCompare(b.id))
}

/** 冲突时确认是否换期；期号不对就不能用原来的玩家视图重试。 */
export async function isCurrentSeason(db: ScopedDB, groupId: string, season: number): Promise<boolean> {
  return (await db.first<{ season: number }>('SELECT season FROM {groups} WHERE group_id = ?;', groupId))?.season === season
}

export interface PlayerChecks {
  /** 也校验这行的版本（不必把该行写回）。 */
  version?: Pick<Player, 'id' | 'ver'>
  /** 校验指定玩家在本群本期的直属人数。 */
  directCounts?: ReadonlyArray<{ id: string; count: number }>
}

/** 3 个公共参数，每人 8 个，每项额外校验 2 个。 */
export function playerBatchSize(checks?: PlayerChecks): number {
  const checkParams = 2 * ((checks?.version ? 1 : 0) + (checks?.directCounts?.length ?? 0))
  return Math.max(0, Math.floor((D1_PARAMETER_LIMIT - 3 - checkParams) / 8))
}

/**
 * 把改过的人写回去。一条语句写一批，校验群期号和玩家版本：群已换期，或读完之后这批里有一行被别人改过
 * （包括本来没有的行被先插入），整条一行都不写。没有的行直接插入（UPSERT），不单独建。
 * 超过单条容量时，各批之间不是原子的；若依赖直属人数，须由调用方在批次之间重新读数和判定。
 */
export async function savePlayers(
  db: ScopedDB,
  groupId: string,
  group: GroupState,
  players: Player[],
  now: number,
  checks?: PlayerChecks,
): Promise<boolean> {
  if (!players.length) return true
  // 同一批里出现同一个人会让 UPSERT 的后一行覆盖前一行，钱和状态都会算错。
  // 正常路径不会这样拼；留一道防线，宁可报错也不能悄悄写错
  const seen = new Set<string>()
  for (const p of players) {
    if (seen.has(p.id)) throw new RangeError(`Duplicate player in save batch: ${p.id}`)
    seen.add(p.id)
  }
  const batchSize = playerBatchSize(checks)
  const directCounts = checks?.directCounts ?? []
  if (batchSize === 0 || (directCounts.length > 0 && players.length > batchSize)) {
    throw new RangeError('Player checks and writes must fit in one D1 statement')
  }
  if (!group.exists) await ensureGroupRow(db, groupId, group)
  const activeWeek = weekIndex(now, CALENDAR_WEEK)
  for (let i = 0; i < players.length; i += batchSize) {
    const chunk = players.slice(i, i + batchSize)
    const params: unknown[] = [groupId, group.season, activeWeek]
    const rows: string[] = []
    const guards = ['EXISTS (SELECT 1 FROM {groups} WHERE group_id = ?1 AND season = ?2)']
    const versionGuard = (id: string, ver: string) => `COALESCE((SELECT ver FROM {players} WHERE group_id = ?1 AND user_id = ${id}), 0) = ${ver}`
    if (checks?.version) {
      params.push(checks.version.id, checks.version.ver)
      guards.push(versionGuard('?4', '?5'))
    }
    const masters = directCounts.map(({ id, count }) => {
      const base = params.length
      params.push(id, count)
      const master = `?${base + 1}`
      guards.push(`COALESCE((SELECT direct_count FROM checked_counts WHERE owner_id = ${master}), 0) = ?${base + 2}`)
      return master
    })
    const countCte = masters.length > 0
      ? `checked_counts AS MATERIALIZED (${directCountSelect(masters.join(', '))}), `
      : ''
    for (const p of chunk) {
      const base = params.length
      params.push(p.id, p.ver + 1, p.nickname, p.currency, p.value, p.master, JSON.stringify(compact(p.data)), p.ver)
      const n = (k: number) => `?${base + k}`
      rows.push(`(${n(1)}, ${n(2)}, ${n(3)}, ${n(4)}, ${n(5)}, ${n(6)}, ${n(7)})`)
      guards.push(versionGuard(n(1), n(8)))
    }
    // 一次判定整批：本语句前面刚写入的行不能改变后面各行的校验结果。
    const res = await db.run(
      `WITH ${countCte}v AS (VALUES ${rows.join(', ')}),
       valid AS MATERIALIZED (SELECT 1 WHERE ${guards.join(' AND ')})
       INSERT INTO {players} (group_id, user_id, season, active_week, ver, nickname, currency, value, master, data)
       SELECT ?1, column1, ?2, ?3, column2, column3, column4, column5, column6, column7 FROM v
       WHERE EXISTS (SELECT 1 FROM valid)
       ON CONFLICT (group_id, user_id) DO UPDATE SET
         season = excluded.season, active_week = excluded.active_week, ver = excluded.ver, nickname = excluded.nickname,
         currency = excluded.currency, value = excluded.value, master = excluded.master, data = excluded.data;`,
      ...params,
    )
    if (res.changes === 0) return false
    for (const p of chunk) p.ver += 1
  }
  return true
}

/** 去掉 undefined 的键，JSON 短一点 */
function compact(data: PlayerData): PlayerData {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as PlayerData
}

/** 退群：释放奴隶、清空存档，只在已结算的轮盘菜单还有效时暂留防重记录。 */
export async function removeMember(db: ScopedDB, groupId: string, userId: string, now = Date.now()): Promise<void> {
  // 释放的奴隶顺手清掉拍卖和求购：人已经走了，旧卡片和旧报价不能再跟着奴隶。
  // 被清掉的求购不在这里退钱（纯 SQL 拿不到买家行）；买家可以 /取消请求 提前退，或等过期自动退
  await db.run(
    `UPDATE {players} SET master = '', ver = ver + 1,
       data = json_remove(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.auction', '$.offers')
     WHERE group_id = ? AND master = ?;`,
    groupId,
    userId,
  )
  // 第 0 期不参与榜单和市场。重入后按新玩家读，只有轮盘的防重水位保留。
  const round = "json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.rouletteRound')"
  const liveRound = `typeof(${round}) = 'integer' AND ${round} >= ?`
  const deleted = await db.run(`DELETE FROM {players} WHERE group_id = ? AND user_id = ? AND NOT (${liveRound});`, groupId, userId, now)
  if (deleted.changes) return
  await db.run(
    `UPDATE {players} SET season = 0, active_week = ?, ver = ver + 1, nickname = '', currency = 0, value = 0, master = '',
       data = json_object('rouletteRound', ${round})
     WHERE group_id = ? AND user_id = ? AND ${liveRound};`,
    weekIndex(now, CALENDAR_WEEK), groupId, userId, now,
  )
}

/**
 * 清理长期不玩的数据：`weeks` 个自然周没有任何写入的玩家行（每周重置开着时它们早就过期了），
 * 以及已经没有玩家的群（群的那一行和奖池那一行）。每行一辈子只会被删一次；没有索引，扫描只花读额度
 */
export async function prune(db: ScopedDB, now: number, weeks: number): Promise<{ players: number; groups: number; pools: number }> {
  const before = weekIndex(now, CALENDAR_WEEK) - weeks
  const players = await db.run('DELETE FROM {players} WHERE active_week < ?;', before)
  const groups = await db.run(
    'DELETE FROM {groups} WHERE NOT EXISTS (SELECT 1 FROM {players} p WHERE p.group_id = {groups}.group_id);',
  )
  const pools = await withPools(db, () =>
    db.run('DELETE FROM {pools} WHERE NOT EXISTS (SELECT 1 FROM {players} p WHERE p.group_id = {pools}.group_id);'),
  )
  return { players: players.changes, groups: groups.changes, pools: pools.changes }
}
