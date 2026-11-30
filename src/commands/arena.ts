import { type Game, type GameReply, noTarget } from '../game.js'
import { type Player, clampValue, nameOf, round2, sample } from '../model.js'
import type { TargetToken } from '../targets.js'
import { amount } from '../text.js'
import { hms } from '../time.js'
import { mySlaves } from './trade.js'

/** 按身价差调整胜率：基础 50%，最多 ±30% */
function slave1Wins(a: Player, b: Player): boolean {
  const top = Math.max(a.value, b.value)
  const diff = a.value - b.value
  const bonus = top > 0 ? Math.min(0.3, (Math.abs(diff) / top) * 0.5) : 0
  return Math.random() < 0.5 + (diff > 0 ? bonus : -bonus)
}

function battleProcess(name1: string, name2: string): string[] {
  const actions = [`${name1}使出浑身解数`, `${name2}奋力反击`, `${name1}展开猛攻`, `${name2}寻找破绽`, `${name1}气势如虹`, `${name2}毫不示弱`]
  const rounds = Math.floor(Math.random() * 2) + 2
  return Array.from({ length: rounds }, () => sample(actions))
}

/**
 * 决斗（上游 slaveArena.js）：/决斗 我的奴隶序号 对手。对手可以是 @群友，也可以是自己的另一个奴隶的序号。
 * 上游不管输赢都记一场胜、都发奖励；这里输了记负场、没有奖励（配置本来就叫「获胜奖励」）。
 * 参赛费里没作为奖励发回来的那部分进群奖池
 */
export async function duel(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const usage = '用法：/决斗 我的奴隶序号 对手（@群友，或你另一个奴隶的序号）\n例如：/决斗 1 @群友 · 发 /我的奴隶 查看序号'
  let slaves: Player[] | undefined
  const resolve = async (t: TargetToken | undefined) => {
    if (!t) return undefined
    if (t.kind === 'mention') return t.id
    slaves ??= await mySlaves(game)()
    return slaves[t.n - 1]?.id
  }
  const id1 = await resolve(tokens[0])
  const id2 = await resolve(tokens[1])
  if (!id1 || !id2) return noTarget(game, `决斗 · 找不到参赛目标\n${usage}`)
  if (id1 === id2) return `决斗 · 参战目标重复\n${usage}`
  if (id2 === game.userId) return `决斗 · 不能和自己打\n${usage}`
  if (id2 === game.session.botId) return `决斗 · 不能挑战机器人\n${usage}`

  return game.mutate([game.userId, id1, id2], (ps) => {
    const me = ps.get(game.userId)!
    const s1 = ps.get(id1)!
    const s2 = ps.get(id2)!
    const cfg = game.cfg
    if (s1.master !== me.id) return { save: [], result: `决斗 · 只能派自己的奴隶参赛\n${usage}` }
    const since = game.now - (me.data.battleAt ?? 0)
    if (!game.ignoreCd && me.data.battleAt && since < cfg.arena_cooldown * 1000) {
      return { save: [], result: `决斗 · 冷却中\n${hms(cfg.arena_cooldown * 1000 - since)}后可再试` }
    }
    if (me.currency < cfg.arena_entry_fee) {
      return { save: [], result: `决斗 · 余额不足\n参赛费 ${amount(cfg.arena_entry_fee)} 金币 · 余额 ${amount(me.currency)}\n发 /打工 赚金币` }
    }

    const process = battleProcess(nameOf(s1), nameOf(s2))
    const won = slave1Wins(s1, s2)
    const [winner, loser] = won ? [s1, s2] : [s2, s1]
    const reward = won ? Math.floor(cfg.arena_entry_fee * cfg.arena_reward_rate) : 0
    const up = Math.floor(winner.value * cfg.arena_value_bonus)
    const down = Math.floor(loser.value * cfg.arena_value_loss)
    const loserBefore = loser.value
    winner.value = round2(winner.value + up)
    loser.value = clampValue(loser.value - down, cfg)
    me.currency = round2(me.currency - cfg.arena_entry_fee + reward)
    me.data.battleAt = game.now
    const stats = me.data.battle ?? { wins: 0, losses: 0 }
    if (won) stats.wins++
    else stats.losses++
    me.data.battle = stats

    const net = reward - cfg.arena_entry_fee
    const change = net > 0 ? `净赚 ${amount(net)} 金币` : net < 0 ? `净亏 ${amount(-net)} 金币` : '金币无增减'
    const valueDelta = round2(loser.value - loserBefore)
    const valueChange = valueDelta === 0 ? '未变' : `实际 ${valueDelta < 0 ? '−' : '+'}${amount(Math.abs(valueDelta))}`
    const floorNote = loser.value > loserBefore - down ? '，触及下限' : ''
    const lines = [
      won ? '决斗 · 获胜' : '决斗 · 落败',
      `${change} · 余额 ${amount(me.currency)}`,
      `${nameOf(winner)}身价 ${amount(winner.value)} 金币（+${amount(up)}）`,
      `${nameOf(loser)}身价 ${amount(loserBefore)} → ${amount(loser.value)}（${valueChange}${floorNote}）`,
      '',
      `胜者：${nameOf(winner)} · 你的战绩 ${amount(stats.wins)} 胜 ${amount(stats.losses)} 负`,
      `参赛费 ${amount(cfg.arena_entry_fee)} 金币 · 奖励 ${amount(reward)} 金币`,
      '决斗过程：',
      ...process,
    ]
    return { save: [me, s1, s2], tax: cfg.arena_entry_fee - reward, result: lines.join('\n') }
  })
}
