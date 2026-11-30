import type { Game, GameReply } from '../game.js'
import { bankOf, clampValue, nameOf, protectOf, round2 } from '../model.js'
import { hoursMinutes } from '../time.js'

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

/**
 * 抢劫（上游 Rob.js）：@ 谁就抢谁（自己的主人也行，赃款打折），不 @ 随机挑。
 * 赃款按对方的防盗率打折。这是拼命的买卖，两头都伤身价：
 * - 成功：到手了也掉身价（rob_success_value_loss）
 * - 失败：罚钱进群奖池；罚不出 1 金币就算没钱，改扣身价（rob_fail_value_loss）
 * 光脚的不怕穿鞋的在这里不成立：没钱可罚的人照样有代价，惯犯会把自己抢进贫困线
 */
export async function rob(game: Game): Promise<GameReply> {
  const cfg = game.cfg
  const cooldown = (since: number) => (!game.ignoreCd && since < cfg.rob_cooldown * 1000 ? `抢劫冷却中，剩余时间：${hoursMinutes(cfg.rob_cooldown * 1000 - since)}` : '')

  const self = (await game.load([game.userId])).get(game.userId)!
  const waiting = cooldown(game.now - (self.data.robAt ?? 0))
  if (waiting) return waiting
  const target = game.mentions[0]?.id ?? (await randomTarget(game, self.master))
  if (!target) return '现在还没有可以抢劫的人'
  if (target === game.userId) return '你不能抢劫自己'

  return game.mutate([game.userId, target], (ps) => {
    const me = ps.get(game.userId)!
    const victim = ps.get(target)!
    const again = cooldown(game.now - (me.data.robAt ?? 0))
    if (again) return { save: [], result: again }
    me.data.robAt = game.now
    const betrayal = victim.id === me.master ? '你居然对自己的主人下手！\n' : ''
    if (Math.random() < cfg.rob_success_rate) {
      const protect = protectOf(bankOf(victim, cfg, game.now), cfg)
      const loot = round2(
        Math.min(victim.currency * cfg.rob_loot_rate * (1 - protect), cfg.rob_max_loot) * (betrayal ? cfg.rob_master_loot_multi : 1),
      )
      me.currency = round2(me.currency + loot)
      victim.currency = round2(victim.currency - loot)
      // 身价已经趴在下限时掉不动（loss 是 0），就别提这一句
      const loss = Math.floor(me.value * cfg.rob_success_value_loss)
      me.value = clampValue(me.value - loss, cfg)
      const exposed = loss > 0 ? `\n下手时被人认了出来，你的身价下降${loss}，现在为${me.value}金币` : ''
      // 对方一分钱都没有时赃款是 0，他的那一行不用写
      return { save: loot > 0 ? [me, victim] : [me], result: `${betrayal}抢劫成功！你从${nameOf(victim)}那里抢到了${loot}金币${exposed}` }
    }
    const penalty = round2(Math.min(me.currency * cfg.rob_penalty, cfg.rob_max_penalty))
    if (penalty >= 1) {
      me.currency = round2(me.currency - penalty)
      return { save: [me], tax: penalty, result: `${betrayal}抢劫失败！你被罚了${penalty}金币（进群奖池）` }
    }
    const loss = Math.floor(me.value * cfg.rob_fail_value_loss)
    me.value = clampValue(me.value - loss, cfg)
    const fine = loss > 0 ? `只能拿身价抵：下降${loss}，现在为${me.value}金币` : '拿不出罚款，也没什么可扣的'
    return { save: [me], result: `${betrayal}抢劫失败！你一分钱都拿不出来，${fine}` }
  })
}
