import type { Config } from '../config.js'
import type { Game, GameReply } from '../game.js'
import { type Player, bankOf, clampValue, nameOf, protectOf, round2 } from '../model.js'
import { amount } from '../text.js'
import { hms } from '../time.js'

/** 随机挑一个这一期玩过的人，排除自己和自己的主人（上游从全体存档里抽，能抽到自己）。要抢主人得显式 @ */
async function randomTarget(game: Game, master: string): Promise<string | undefined> {
  const row = await game.db.first<{ user_id: string }>(
    'SELECT user_id FROM {players} WHERE group_id = ? AND season = ? AND user_id != ? AND user_id != ? ORDER BY RANDOM() LIMIT 1;',
    game.groupId,
    game.group.season,
    game.userId,
    master,
  )
  return row?.user_id
}

function deductValue(player: Player, rate: number, cfg: Config): number {
  const before = player.value
  const requested = Math.floor(before * rate)
  // 0 不扣；当前身价已经不高于下限时，不能借扣减把它抬高。
  if (requested <= 0 || before <= cfg.min_value) return 0
  player.value = clampValue(before - requested, cfg)
  return round2(before - player.value)
}

/**
 * 抢劫（上游 Rob.js）：@ 谁就抢谁（自己的主人也行，赃款打折），不 @ 随机挑。
 * 赃款按对方的防盗率打折。这是拼命的买卖，两头都伤身价：
 * - 成功：到手了也掉身价（rob_success_value_loss）
 * - 失败：罚钱进群奖池；本次罚金不足 1 金币时改扣身价（rob_fail_value_loss）
 * 惯犯可能把自己抢进贫困线。
 */
export async function rob(game: Game): Promise<GameReply> {
  const cfg = game.cfg
  const cooldown = (since: number) => (!game.ignoreCd && since < cfg.rob_cooldown * 1000 ? `抢劫 · 冷却中\n${hms(cfg.rob_cooldown * 1000 - since)}后可再试` : '')

  const self = (await game.load([game.userId])).get(game.userId)!
  const waiting = cooldown(game.now - (self.data.robAt ?? 0))
  if (waiting) return waiting
  const target = game.mentions[0]?.id ?? (await randomTarget(game, self.master))
  if (!target) return '抢劫 · 暂无随机目标\n指定目标：/抢劫 @群友'
  if (target === game.userId) return '抢劫 · 不能抢自己\n换个目标：/抢劫 @群友，或发 /抢劫 随机挑人'

  return game.mutate([game.userId, target], (ps) => {
    const me = ps.get(game.userId)!
    const victim = ps.get(target)!
    const again = cooldown(game.now - (me.data.robAt ?? 0))
    if (again) return { save: [], result: again }
    me.data.robAt = game.now
    const betrayal = victim.id === me.master ? '\n抢劫对象是你的主人' : ''
    if (Math.random() < cfg.rob_success_rate) {
      const protect = protectOf(bankOf(victim, cfg, game.now), cfg)
      const loot = round2(
        Math.min(victim.currency * cfg.rob_loot_rate * (1 - protect), cfg.rob_max_loot) * (betrayal ? cfg.rob_master_loot_multi : 1),
      )
      me.currency = round2(me.currency + loot)
      victim.currency = round2(victim.currency - loot)
      const loss = deductValue(me, cfg.rob_success_value_loss, cfg)
      const exposed = loss > 0 ? `（下降 ${amount(loss)}）` : ''
      // 对方一分钱都没有时赃款是 0，他的那一行不用写
      return {
        save: loot > 0 ? [me, victim] : [me],
        result: `抢劫 · 成功\n到手 ${amount(loot)} 金币 · 余额 ${amount(me.currency)}\n身价 ${amount(me.value)} 金币${exposed}\n\n目标：${nameOf(victim)}${betrayal}`,
      }
    }
    const penalty = round2(Math.min(me.currency * cfg.rob_penalty, cfg.rob_max_penalty))
    if (penalty >= 1) {
      me.currency = round2(me.currency - penalty)
      return { save: [me], tax: penalty, result: `抢劫 · 失败\n罚款 ${amount(penalty)} 金币 · 余额 ${amount(me.currency)}\n\n罚金用途：群奖池${betrayal}` }
    }
    const loss = deductValue(me, cfg.rob_fail_value_loss, cfg)
    const fine = loss > 0 ? `身价 ${amount(me.value)} 金币（下降 ${amount(loss)}）` : `身价 ${amount(me.value)} 金币（不变）`
    return { save: [me], result: `抢劫 · 失败\n${fine} · 余额 ${amount(me.currency)}\n\n罚金不足 1 金币，未扣金币${betrayal}` }
  })
}
