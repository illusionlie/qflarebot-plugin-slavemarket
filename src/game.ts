import type { CommandInput, OutgoingMessage, PluginContext, ScopedDB, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { type Player, nameOf, touchBank } from './model.js'
import { type GroupState, addFund, isCurrentSeason, loadPlayers, loadPoor, loadSeason, loadSlaves, savePlayers } from './store.js'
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
  /**
   * 本群这一期的贫困线（store.ts 的 poorOf）。同一条命令里多次调用只查一次，mutate 重试时也复用：
   * 命令里用得着它的地方都在改身价之前，并发请求造成的偏差是无害的。
   * 传了 `value` 且不低于初始身价时不用查：贫困线里的人身价一定低于初始身价
   */
  poorSet(value?: number): Promise<Set<string>>
  /**
   * 读 → 算 → 写回。写回带版本号校验，中途被别人改过就重读重算（最多 3 次）。
   * `fn` 返回要写回的人和结果；什么都没改就给空数组，不产生写入。
   * 写回前会给每个要写回的人结一次银行利息（model.ts 的 touchBank）
   */
  mutate<T>(ids: string[], fn: (players: Map<string, Player>) => Promise<Mutation<T>> | Mutation<T>): Promise<T>
}

export interface Mutation<T> {
  save: Player[]
  result: T
  /** 这次操作进群奖池的钱（手续费、罚金……）。写回成功后才入池 */
  tax?: number
  /** 玩家行已落库但奖池入账失败时的可选回复 */
  taxFailureResult?: T
}

export type GameReply = OutgoingMessage | OutgoingMessage[] | undefined

class Conflict extends Error {}
class SeasonChanged extends Error {}

/** 需要目标却一个都没找到：回复用法，并把平台推来的 mentions 结构写进日志，@ 了还识别不了时好查 */
export function noTarget(game: Game, reply: string): string {
  game.ctx.logger.warn('奴隶市场没找到 @ 的目标', mentionDiagnostics(game.session))
  return reply
}

const ATTEMPTS = 3
const NO_POOR: Set<string> = new Set()

function createGame(session: Session, ctx: PluginContext<Config>, group: GroupState, now: number): Game {
  const groupId = session.targetId
  const mentions = mentionedUsers(session)
  const names = new Map<string, string>()
  for (const m of mentions) if (m.username) names.set(m.id, m.username)
  if (session.userName) names.set(session.userId, session.userName)
  let poor: Promise<Set<string>> | undefined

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
    async load(ids) {
      const players = await loadPlayers(ctx.db, groupId, ids, group.season, ctx.config)
      for (const p of players.values()) {
        const name = names.get(p.id)
        if (name) p.nickname = name
      }
      return players
    },
    poorSet(value) {
      if (value !== undefined && value >= ctx.config.reset_base_value) return Promise.resolve(NO_POOR)
      poor ??= loadPoor(ctx.db, groupId, group.season, ctx.config)
      return poor
    },
    async mutate(ids, fn) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const players = await game.load(ids)
        const { save, result, tax, taxFailureResult } = await fn(players)
        if (!save.length) return result
        // 余额每次变动都要走这里，所以写回前把上一段的利息结掉、按新余额重新快照计息基数
        for (const p of save) touchBank(p, ctx.config, now)
        if (!(await savePlayers(ctx.db, groupId, group, save, now))) {
          if (!(await isCurrentSeason(ctx.db, groupId, group.season))) throw new SeasonChanged()
          continue
        }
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
  }
  return game
}

/**
 * 贫困线的连带效果，每条命令开头先跑一遍（消息放在回复最前面）：
 * - 自己的主人垫底了 → 趁机跑路。这样奴隶发 /赎身 之类不用特殊处理，外壳已经先把他放出来了
 * - 自己垫底了 → 名下的奴隶全部跑路
 * 写回都走 mutate（吃 CAS 重试，主仆关系和奴隶列表在 fn 里现读）；什么都没发生就一次写入都不产生
 */
async function enforcePoverty(game: Game, out: OutgoingMessage[]): Promise<void> {
  if (game.cfg.poverty_count <= 0) return
  // 先拿自己的那一行挡掉绝大多数命令：贫困线里的人身价一定低于初始身价，自己和主人的身价都不低就不用扫全群
  const base = game.cfg.reset_base_value
  const self = (await game.load([game.userId])).get(game.userId)!
  if (self.value >= base) {
    if (!self.master) return
    if ((await game.load([self.master])).get(self.master)!.value >= base) return
  }

  const poor = await game.poorSet()
  if (!poor.size) return

  const master = await game.mutate([game.userId], async (ps) => {
    const me = ps.get(game.userId)!
    if (!me.master || !poor.has(me.master)) return { save: [], result: '' }
    const name = nameOf((await game.load([me.master])).get(me.master)!)
    me.master = ''
    delete me.data.boughtAt
    return { save: [me], result: name }
  })
  if (master) out.push(`贫困线 · 恢复自由身\n主人 ${master} 跌入贫困线，你已离开。`)

  if (!poor.has(game.userId)) return
  const names = await game.mutate([], async () => {
    const slaves = await loadSlaves(game.db, game.groupId, game.userId, game.group.season, game.cfg)
    if (!slaves.length) return { save: [], result: '' }
    for (const s of slaves) {
      s.master = ''
      delete s.data.boughtAt
    }
    return { save: slaves, result: slaves.map(nameOf).join('、') }
  })
  if (names) out.push(`贫困线 · 名下奴隶已离开\n离开：${names}\n暂不能购买奴隶，可用 /打工 提升身价。`)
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
  if (session.scene !== 'group') return ['请在 QQ 群里使用这个游戏指令。']
  const out: OutgoingMessage[] = []
  try {
    const now = Date.now()
    const { state, advanced } = await loadSeason(ctx.db, session.targetId, now, ctx.config)
    if (advanced) out.push(recapText(advanced))
    const game = createGame(session, ctx, state, now)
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
