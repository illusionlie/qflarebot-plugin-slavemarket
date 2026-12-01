import type { CommandInput, OutgoingMessage, PluginContext, ScopedDB, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { refundOffers } from './escrow.js'
import { type Player, clearTradeState, defaultLiveValue, directValueEnabled, liveValue, nameOf, round2, touchBank } from './model.js'
import { type GroupState, type PlayerChecks, type PovertyWitness, addFund, isCurrentSeason, loadPlayers, loadPoor, loadSeason, loadSlaves, playerBatchSize, savePlayers } from './store.js'
import { type Mentioned, mentionDiagnostics, mentionedUsers } from './targets.js'
import { recapText } from './boards.js'

/** 一条命令（或一次按键回调）的上下文：本群第几期、谁发的、@ 了谁 */
export interface Game {
  session: Session
  ctx: PluginContext<Config>
  cfg: Config
  db: ScopedDB
  groupId: string
  userId: string
  now: number
  group: GroupState
  /** 无视冷却 */
  ignoreCd: boolean
  mentions: Mentioned[]
  /** 读玩家；自己和被 @ 的人顺手换上消息里带的最新昵称（只在这个人被写回时才落库） */
  load(ids: string[]): Promise<Map<string, Player>>
  /** 同一次读取内带上估值需要的直属人数。 */
  loadValued(ids: string[]): Promise<Map<string, Player>>
  /** 只返回所问玩家中的贫困证据；免评时不扫全群。 */
  poorSetFor(...players: Player[]): Promise<ReadonlyMap<string, PovertyWitness>>
  /** 交易必须使用与本次读取一致的贫困判定，否则重试。 */
  isPoorForTrade(player: Player): Promise<boolean>
  /** 读 → 算 → 写回；版本或直属人数变动时重读重算（最多 3 次）。 */
  mutate<T>(ids: string[], fn: (players: Map<string, Player>) => Promise<Mutation<T>> | Mutation<T>, withCounts?: boolean): Promise<T>
  releasePoorSlaves(self: Player, out: OutgoingMessage[]): Promise<void>
}

export interface Mutation<T> {
  save: Player[]
  checks?: PlayerChecks
  result: T
  /** 这次操作进群奖池的钱（手续费、罚金……）。写回成功后才入池 */
  tax?: number
  /** 玩家行已落库但奖池入账失败时的可选回复 */
  taxFailureResult?: T
}

export type GameReply = OutgoingMessage | OutgoingMessage[] | undefined

class Conflict extends Error {}
class StalePoverty extends Error {}
class SeasonChanged extends Error {}

/** 需要目标却一个都没找到：回复用法，并把平台推来的 mentions 结构写进日志，@ 了还识别不了时好查 */
export function noTarget(game: Game, reply: string): string {
  game.ctx.logger.warn('奴隶市场没找到 @ 的目标', mentionDiagnostics(game.session))
  return reply
}

const ATTEMPTS = 3
const NO_POOR: ReadonlyMap<string, PovertyWitness> = new Map()

function povertyChecks(witness: PovertyWitness, count: number, withCounts: boolean): PlayerChecks {
  return {
    version: witness,
    directCounts: withCounts ? [{ id: witness.id, count }] : undefined,
  }
}

function createGame(session: Session, ctx: PluginContext<Config>, group: GroupState, now: number): Game {
  const groupId = session.targetId
  const mentions = mentionedUsers(session)
  const names = new Map<string, string>()
  for (const m of mentions) if (m.username) names.set(m.id, m.username)
  if (session.userName) names.set(session.userId, session.userName)
  const cfg = ctx.config
  const withDirectCounts = directValueEnabled(cfg)
  const initial = defaultLiveValue(cfg)
  let poor: Promise<ReadonlyMap<string, PovertyWitness>> | undefined

  async function readPlayers(ids: string[], withCounts: boolean) {
    const players = await loadPlayers(ctx.db, groupId, ids, group.season, cfg, withCounts && withDirectCounts)
    for (const p of players.values()) {
      const name = names.get(p.id)
      if (name) p.nickname = name
    }
    return players
  }

  const eligible = (p: Player) => cfg.poverty_count > 0 && p.isCurrent && liveValue(p, cfg) !== initial
  const povertySnapshot = () => (poor ??= loadPoor(ctx.db, groupId, group.season, cfg))
  const matches = (p: Player, w: PovertyWitness | undefined) => w?.ver === p.ver && (!withDirectCounts || p.directCount === w.directCount)

  async function povertyFor(players: Player[]) {
    if (cfg.poverty_count <= 0 || (!poor && !players.some(eligible))) return NO_POOR
    if (poor) {
      const cached = await poor
      if (players.every((p) => p.isCurrent ? matches(p, cached.get(p.id)) : !cached.has(p.id))) return cached
      poor = undefined
    }
    return povertySnapshot()
  }

  async function saveCurrent(players: Player[], checks?: PlayerChecks): Promise<boolean> {
    // 所有改动余额的命令都从这里刷新利息快照；只读校验行不动。
    for (const p of players) touchBank(p, cfg, now)
    const saved = await savePlayers(ctx.db, groupId, group, players, now, checks)
    poor = undefined
    if (!saved && !(await isCurrentSeason(ctx.db, groupId, group.season))) throw new SeasonChanged()
    return saved
  }

  const game: Game = {
    session,
    ctx,
    cfg: ctx.config,
    db: ctx.db,
    groupId,
    userId: session.userId,
    now,
    group,
    ignoreCd: ctx.config.ignore_cd_users.includes(session.userId),
    mentions,
    load: (ids) => readPlayers(ids, false),
    loadValued: (ids) => readPlayers(ids, true),
    async poorSetFor(...players) {
      const snapshot = await povertyFor(players)
      const witnesses = new Map<string, PovertyWitness>()
      for (const p of players) {
        const w = snapshot.get(p.id)
        if (w?.isPoor) witnesses.set(p.id, w)
      }
      return witnesses
    },
    async isPoorForTrade(p) {
      const snapshot = await povertyFor([p])
      if (snapshot === NO_POOR) return false
      const witness = snapshot.get(p.id)
      // 连「不贫困」也要来自本次读取的版本和直属人数。
      if (p.isCurrent ? !matches(p, witness) : witness !== undefined) throw new StalePoverty()
      return witness?.isPoor ?? false
    },
    async mutate<T>(ids: string[], fn: (players: Map<string, Player>) => Promise<Mutation<T>> | Mutation<T>, withCounts = false) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const players = await readPlayers(ids, withCounts)
        let mutation: Mutation<T>
        try {
          mutation = await fn(players)
        } catch (err) {
          if (!(err instanceof StalePoverty)) throw err
          poor = undefined
          if (!(await isCurrentSeason(ctx.db, groupId, group.season))) throw new SeasonChanged()
          continue
        }
        const { save, checks, result, tax, taxFailureResult } = mutation
        if (!save.length) return result
        if (!(await saveCurrent(save, checks))) continue
        // 有意放在写回之后：这一步失败只是少记一笔税，玩家的钱已经按新数写好了。
        // 所以不能把错抛给用户——转账没有冷却，他看到报错重发一次就是真转了两笔
        if (tax && tax > 0) {
          try {
            await addFund(ctx.db, groupId, tax)
          } catch (err) {
            ctx.logger.warn('奴隶市场奖池入账失败，玩家数据已保存', { tax, error: err instanceof Error ? err.message : String(err) })
            return taxFailureResult ?? result
          }
        }
        return result
      }
      throw new Conflict()
    },
    async releasePoorSlaves(self, out) {
      const escaped: string[] = []
      let pending: PovertyWitness | undefined
      try {
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          // 若只是某一名下属的版本变了，继续本轮，不把自己的解绑误认为外部变化。
          const continuing = pending && matches(self, pending) ? pending : undefined
          const witness = continuing ?? (await game.poorSetFor(self)).get(self.id)
          pending = undefined
          if (!witness) return
          const slaves = await loadSlaves(ctx.db, groupId, self.id, group.season, cfg)
          if (!withDirectCounts || slaves.length === witness.directCount) {
            const size = playerBatchSize(povertyChecks(witness, witness.directCount, withDirectCounts))
            let released = 0
            while (released < slaves.length) {
              const batch = slaves.slice(released, released + size)
              for (const s of batch) {
                s.master = ''
                delete s.data.boughtAt
                // 求购随跑路清掉；买家可以 /取消请求 提前退，或等过期自动退
                clearTradeState(s)
              }
              // 同一轮判定放完；前几批自己的解绑不算冲突，人数只扣已成功写入的行。
              if (!(await saveCurrent(batch, povertyChecks(witness, witness.directCount - released, withDirectCounts)))) break
              escaped.push(...batch.map(nameOf))
              released += batch.length
            }
            if (released === slaves.length) return
            if (released || continuing) pending = { ...witness, directCount: witness.directCount - released }
          }
          poor = undefined
          self = (await game.loadValued([self.id])).get(self.id)!
        }
        throw new Conflict()
      } finally {
        if (escaped.length) out.push(`你的身价在本群垫底（贫困线）：不能购买奴隶，${escaped.join('、')}跑路了`)
      }
    },
  }
  return game
}

/**
 * 贫困线的连带效果，每条命令开头先跑一遍（消息放在回复最前面）：
 * - 自己的主人垫底了 → 趁机跑路。这样奴隶发 /赎身 之类不用特殊处理，外壳已经先把他放出来了
 * - 自己垫底了 → 名下的奴隶全部跑路
 * 每批写入都校验关系和贫困证据；没有需要解绑的人就不写库。
 */
async function enforcePoverty(game: Game, out: OutgoingMessage[]): Promise<void> {
  if (game.cfg.poverty_count <= 0) return
  const withCounts = directValueEnabled(game.cfg)
  let self = (await game.loadValued([game.userId])).get(game.userId)!
  const owner = self.master ? (await game.loadValued([self.master])).get(self.master)! : undefined
  const poor = await game.poorSetFor(...(owner ? [self, owner] : [self]))

  if (owner && poor.has(owner.id)) {
    const master = await game.mutate([game.userId], async (ps) => {
      const me = ps.get(game.userId)!
      if (!me.master) return { save: [], result: '' }
      const currentOwner = (await game.loadValued([me.master])).get(me.master)!
      const witness = (await game.poorSetFor(currentOwner)).get(currentOwner.id)
      if (!witness) return { save: [], result: '' }
      // 跑路时把别人挂在你身上的求购退掉，别让买家的冻结跟着一起失踪
      const refunded = await refundOffers(game, me)
      me.master = ''
      delete me.data.boughtAt
      clearTradeState(me)
      return {
        save: [me, ...refunded],
        checks: povertyChecks(witness, witness.directCount, withCounts),
        result: nameOf(currentOwner),
      }
    })
    if (master) out.push(`你的主人${master}身价在本群垫底，你趁机跑路了，现在是自由身`)
    // 解绑或重试可能改变自己的实时身价或排名，重新读取后再处理名下的人。
    self = (await game.loadValued([game.userId])).get(game.userId)!
  }

  await game.releasePoorSlaves(self, out)
}

/**
 * 求购冻结到期就退回买家余额。不主动扫全群：只结算当前操作者自己的冻结，
 * 其他买家的冻结等他们下次来玩时再退；主人接受时会再校验一次，过期的不算数
 */
async function settleEscrow(game: Game): Promise<void> {
  const escrow = (await game.load([game.userId])).get(game.userId)?.data.escrow
  if (!escrow || game.now <= escrow.endsAt) return
  await game.mutate([game.userId], (players) => {
    const me = players.get(game.userId)!
    const pending = me.data.escrow
    if (!pending || game.now <= pending.endsAt) return { save: [], result: undefined }
    me.currency = round2(me.currency + pending.amount)
    delete me.data.escrow
    return { save: [me], result: undefined }
  })
}

/**
 * 游戏外壳，命令（play）和按键回调（commands/roulette.ts）共用：只能在群里玩；先确认本群第几期
 * （到点了就换期，把上期回顾放在回复最前面），再落实贫困线的连带效果，最后跑处理器本身。
 * 换期、贫困线、出错的提示只写在这一处，两个入口不会走样
 */
export async function runGame(
  session: Session,
  ctx: PluginContext<Config>,
  handler: (game: Game) => Promise<GameReply> | GameReply,
): Promise<OutgoingMessage[]> {
  if (session.scene !== 'group') return ['该游戏只能在群内使用']
  const out: OutgoingMessage[] = []
  try {
    const now = Date.now()
    const { state, advanced } = await loadSeason(ctx.db, session.targetId, now, ctx.config)
    if (advanced) out.push(recapText(advanced))
    const game = createGame(session, ctx, state, now)
    await settleEscrow(game)
    await enforcePoverty(game, out)
    const reply = await handler(game)
    if (Array.isArray(reply)) out.push(...reply)
    else if (reply !== undefined) out.push(reply)
  } catch (err) {
    if (err instanceof SeasonChanged) {
      out.push('本群刚刚换期，本次操作已中止，请重新发指令')
    } else if (err instanceof Conflict) {
      out.push('刚才有人同时改了相关数据，请再试一次')
    } else {
      ctx.logger.error('奴隶市场处理命令出错', { error: err instanceof Error ? err.stack ?? err.message : String(err) })
      out.push('处理请求时出错，请稍后再试。')
    }
  }
  return out
}

/** 命令处理器：走游戏外壳，命令的参数一起交给处理器 */
export function play(handler: (game: Game, input: CommandInput<Config>) => Promise<GameReply> | GameReply) {
  return (input: CommandInput<Config>): Promise<OutgoingMessage[]> => runGame(input.session, input.ctx, (game) => handler(game, input))
}
