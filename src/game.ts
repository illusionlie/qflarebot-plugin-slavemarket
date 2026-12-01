import type { CommandInput, OutgoingMessage, PluginContext, ScopedDB, Session } from '@qqbot/sdk'
import type { Config } from './config.js'
import { type Player, defaultLiveValue, liveValue, nameOf, touchBank } from './model.js'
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
  /** 贫困线（store.ts 的 poorOf）。传入的玩家都免评时不查；同一命令内复用，写入或冲突后清空。 */
  poorSetFor(...players: Player[]): Promise<ReadonlyMap<string, number>>
  /**
   * 读 → 算 → 写回。写回带版本号校验，中途被别人改过就重读重算（最多 3 次）。
   * `fn` 返回要写回的人和结果；什么都没改就给空数组，不产生写入。
   * 写回前会给每个要写回的人结一次银行利息（model.ts 的 touchBank）
   */
  mutate<T>(ids: string[], fn: (players: Map<string, Player>) => Promise<Mutation<T>> | Mutation<T>): Promise<T>
}

export interface Mutation<T> {
  save: Player[]
  /** 依赖了另一行的判定，也校验该行版本，但不写回。 */
  check?: Pick<Player, 'id' | 'ver'>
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
const NO_POOR: ReadonlyMap<string, number> = new Map()

function createGame(session: Session, ctx: PluginContext<Config>, group: GroupState, now: number): Game {
  const groupId = session.targetId
  const mentions = mentionedUsers(session)
  const names = new Map<string, string>()
  for (const m of mentions) if (m.username) names.set(m.id, m.username)
  if (session.userName) names.set(session.userId, session.userName)
  let poor: Promise<ReadonlyMap<string, number>> | undefined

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
    poorSetFor(...players) {
      const cfg = ctx.config
      if (cfg.poverty_count <= 0) return Promise.resolve(NO_POOR)
      const initial = defaultLiveValue(cfg)
      if (!players.some((p) => p.isCurrent && liveValue(p, cfg) !== initial)) return Promise.resolve(NO_POOR)
      poor ??= loadPoor(ctx.db, groupId, group.season, cfg)
      return poor
    },
    async mutate(ids, fn) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const players = await game.load(ids)
        const { save, check, result, tax, taxFailureResult } = await fn(players)
        if (!save.length) return result
        // 余额每次变动都要走这里，所以写回前把上一段的利息结掉、按新余额重新快照计息基数
        for (const p of save) touchBank(p, ctx.config, now)
        const saved = await savePlayers(ctx.db, groupId, group, save, now, check)
        poor = undefined
        if (!saved) {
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
  let self = (await game.load([game.userId])).get(game.userId)!
  const owner = self.master ? (await game.load([self.master])).get(self.master)! : undefined
  const poor = await game.poorSetFor(...(owner ? [self, owner] : [self]))

  if (owner && poor.has(owner.id)) {
    const master = await game.mutate([game.userId], async (ps) => {
      const me = ps.get(game.userId)!
      if (!me.master) return { save: [], result: '' }
      const currentOwner = (await game.load([me.master])).get(me.master)!
      const ver = (await game.poorSetFor(currentOwner)).get(currentOwner.id)
      if (ver === undefined) return { save: [], result: '' }
      me.master = ''
      delete me.data.boughtAt
      return { save: [me], check: { id: currentOwner.id, ver }, result: nameOf(currentOwner) }
    })
    if (master) out.push(`你的主人${master}身价在本群垫底，你趁机跑路了，现在是自由身`)
    // 上一步可能因主人的余额变化而重算排名，接下来用新名单决定自己的事。
    self = (await game.load([game.userId])).get(game.userId)!
  }

  if (!(await game.poorSetFor(self)).has(self.id)) return
  const names = await game.mutate([game.userId], async (ps) => {
    const me = ps.get(game.userId)!
    const ver = (await game.poorSetFor(me)).get(me.id)
    if (ver === undefined) return { save: [], result: '' }
    const slaves = await loadSlaves(game.db, game.groupId, me.id, game.group.season, game.cfg)
    if (!slaves.length) return { save: [], result: '' }
    for (const s of slaves) {
      s.master = ''
      delete s.data.boughtAt
    }
    return { save: slaves, check: { id: me.id, ver }, result: slaves.map(nameOf).join('、') }
  })
  if (names) out.push(`你的身价在本群垫底（贫困线）：不能购买奴隶，${names}跑路了`)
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
