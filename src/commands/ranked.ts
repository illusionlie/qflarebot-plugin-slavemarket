import { type Game, type GameReply, noTarget } from '../game.js'
import { INITIAL_RANK_SCORE, nameOf, round2, sample, tierBonus, tierOf } from '../model.js'
import type { TargetToken } from '../targets.js'
import { amount } from '../text.js'
import { hms } from '../time.js'
import { mySlaves, resolveTarget } from './trade.js'

const OPPONENTS = [
  { name: '流浪剑客', score: 800, specialEffect: '剑术精湛，容易造成暴击' },
  { name: '江湖大侠', score: 1200, specialEffect: '内力深厚，防御力强' },
  { name: '武林高手', score: 1600, specialEffect: '轻功绝顶，闪避率高' },
  { name: '绝世高手', score: 2000, specialEffect: '武学通神，全面强化' },
  { name: '隐世门派弟子', score: 1400, specialEffect: '招式诡异，难以预测' },
  { name: '江湖杀手', score: 1100, specialEffect: '出手狠辣，伤害提升' },
  { name: '武馆教习', score: 900, specialEffect: '经验丰富，稳扎稳打' },
  { name: '散打高手', score: 1300, specialEffect: '近身搏斗见长' },
]

const EVENTS = [
  { name: '天气晴朗', effect: 1.1, desc: '状态绝佳' },
  { name: '狂风暴雨', effect: 0.9, desc: '行动受限' },
  { name: '月黑风高', effect: 1.2, desc: '战力提升' },
  { name: '人来人往', effect: 0.95, desc: '注意力分散' },
  { name: '良辰吉日', effect: 1.15, desc: '运势加成' },
]

/** 分数相差 300 以内的对手里随机挑，一个都没有就全体随机 */
function matchOpponent(score: number) {
  const near = OPPONENTS.filter((o) => Math.abs(o.score - score) <= 300)
  return sample(near.length ? near : OPPONENTS)
}

/** Elo，K = 32 */
function scoreChange(score: number, opponent: number, win: boolean): number {
  const expected = 1 / (1 + Math.pow(10, (opponent - score) / 400))
  return Math.floor(32 * (win ? 1 - expected : 0 - expected))
}

const TIER_TABLE = '段位分数\n青铜：0–999 分\n白银：1,000–1,399 分\n黄金：1,400–1,799 分\n铂金：1,800–2,199 分\n钻石：2,200 分以上'

/** 排位赛：看自己奴隶的段位。上游会顺手给没打过的奴隶写一份初始数据，这里现算、不写 */
export async function rankingInfo(game: Game): Promise<GameReply> {
  const slaves = await mySlaves(game)()
  if (!slaves.length) return '排位赛 · 暂无参赛奴隶\n先发 /购买奴隶 @群友，再报名参赛。'
  const lines = ['排位赛 · 我的奴隶']
  slaves.forEach((s, i) => {
    const rank = s.data.rank ?? { score: INITIAL_RANK_SCORE, matches: 0 }
    lines.push(`${i + 1}. ${nameOf(s)} · ${tierOf(rank.score)} ${amount(rank.score)} 分 · ${amount(rank.matches)} 场`)
  })
  lines.push(`\n${TIER_TABLE}\n\n参赛：/参加排位赛 序号`)
  return lines.join('\n')
}

/**
 * 参加排位赛（上游 slaveRanking.js）。上游的奖励只有 |分数变化| × 0.1，配置里的基础奖励、胜利加成、
 * 段位倍率都没用上；这里按配置的说明算：(基础奖励 + |分数变化| × 0.1) × 赛前段位倍率，赢了再 × (1 + 胜利加成)。
 * 胜率也看身价：奴隶身价是对手「身价」（对手分数 × ranking_npc_value_scale）的 2 倍，胜率就 +ranking_value_bonus，
 * 一半就 −，夹在 30% ~ 70% 之间，再乘事件效果。Elo（K = 32）和匹配不变
 */
export async function joinRanking(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], mySlaves(game))
  if (!target) return noTarget(game, '排位赛 · 找不到参赛奴隶\n参赛：/参加排位赛 序号 或 /参加排位赛 @群友\n发 /我的奴隶 查看序号')
  return game.mutate([game.userId, target], (ps) => {
    const me = ps.get(game.userId)!
    const slave = ps.get(target)!
    const cfg = game.cfg
    if (slave.master !== me.id) return { save: [], result: '排位赛 · 只能派自己的奴隶参赛\n发 /我的奴隶 查看序号，再发 /参加排位赛 序号' }
    const since = game.now - (me.data.rankingAt ?? 0)
    if (!game.ignoreCd && me.data.rankingAt && since < cfg.ranking_cooldown * 1000) {
      return { save: [], result: `排位赛 · 冷却中\n${hms(cfg.ranking_cooldown * 1000 - since)}后可再试` }
    }

    const rank = slave.data.rank ?? { score: INITIAL_RANK_SCORE, matches: 0 }
    const tierBefore = tierOf(rank.score)
    const event = sample(EVENTS)
    const opponent = matchOpponent(rank.score)
    // 身价非正（或对手身价非正）时比值按 1 算，shift 为 0，回到五五开
    const npcValue = opponent.score * cfg.ranking_npc_value_scale
    const ratio = slave.value > 0 && npcValue > 0 ? slave.value / npcValue : 1
    const shift = cfg.ranking_value_bonus * Math.log2(ratio)
    const p = Math.min(0.7, Math.max(0.3, 0.5 + shift)) * event.effect
    const win = Math.random() < p
    const diff = scoreChange(rank.score, opponent.score, win)
    rank.score += diff
    rank.matches++
    slave.data.rank = rank
    const reward = Math.floor((cfg.ranking_base_reward + Math.abs(diff) * 0.1) * tierBonus(tierBefore, cfg) * (win ? 1 + cfg.ranking_win_bonus : 1))
    me.currency = round2(me.currency + reward)
    me.data.rankingAt = game.now

    return {
      save: [me, slave],
      result: [
        win ? '排位赛 · 获胜' : '排位赛 · 落败',
        `${tierOf(rank.score)} · ${amount(rank.score)} 分（${diff > 0 ? '+' : ''}${amount(diff)}）`,
        `奖励 ${amount(reward)} 金币 · 余额 ${amount(me.currency)}`,
        '',
        `对阵：${nameOf(slave)} vs ${opponent.name} · 第 ${amount(rank.matches)} 场`,
        `事件：${event.name}（${event.desc}）`,
        `对手特性：${opponent.specialEffect}`,
      ].join('\n'),
    }
  })
}
