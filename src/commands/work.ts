import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { type Game, type GameReply } from '../game.js'
import { type Player, clampValue, nameOf, randInt, round2, sample } from '../model.js'
import { type WorkLine, renderImage, workHtml } from '../render.js'
import { hms } from '../time.js'
import { mySlaves } from './trade.js'

type WorkResult =
  | { kind: 'text'; text: string }
  | { kind: 'report'; lines: WorkLine[]; wages: number; expense: string; balance: number; growth: string }

/** 开销文案里都带着金额（「花费了15金币」）：加载时就把数字抠出来，运行时只查表；没写数字的算 0 */
const EXPENSES = copywriting.expenses.map((text) => ({ text, amount: Number(/\d+/.exec(text)?.[0] ?? 0) }))

/** 收入里按身价算的那部分：身价 ÷ 除数，除数越小拿得越多 */
function valuePart(value: number, cfg: Config): number {
  return randInt(Math.floor(value / cfg.work_value_divisor_max), Math.floor(value / cfg.work_value_divisor_min))
}

/** 打一次工涨多少身价：身价的 work_value_gain_rate，至少 work_value_min_gain */
function gain(p: Player, cfg: Config): number {
  return round2(Math.max(cfg.work_value_min_gain, Math.floor(p.value * cfg.work_value_gain_rate)))
}

/** 冷却提示里的「每 X 一次」：能整除才说小时、分钟，不然说秒 */
function everyText(sec: number): string {
  return sec % 3600 === 0 ? `${sec / 3600}小时` : sec % 60 === 0 ? `${sec / 60}分钟` : `${sec}秒`
}

/** 打工（上游 work.js）：没奴隶自己打工，有奴隶派奴隶去。每次打工都涨身价，这是身价的主要来源 */
export async function work(game: Game): Promise<GameReply> {
  const result = await game.mutate<WorkResult>([game.userId], async (ps) => {
    const me = ps.get(game.userId)!
    const cfg = game.cfg
    const next = me.data.workAt ?? 0
    if (!game.ignoreCd && game.now < next) {
      // 冷却按身份说：尊贵的奴隶主走的是 60 秒那一档
      const every = cfg.slaveowner_users.includes(me.id) ? cfg.work_slaveowner_cooldown : cfg.work_cooldown
      return { save: [], result: { kind: 'text', text: `每${everyText(every)}一次，剩余CD：${hms(next - game.now)}` } }
    }

    const slaves = await mySlaves(game)()
    if (!slaves.length) {
      // 尊贵的奴隶主（Bot 主人）没奴隶时保持上游的算法：收入高得多，冷却也短
      const owner = cfg.slaveowner_users.includes(me.id)
      const wages = owner
        ? randInt(100, 2000) + randInt(Math.floor(me.value / 10), Math.floor(me.value / 5))
        : randInt(cfg.work_base_min, cfg.work_base_max) + valuePart(me.value, cfg)
      const up = gain(me, cfg)
      const head = owner ? `您是尊贵的奴隶主\n【您】${sample(copywriting.slaveowner)}` : `你没有群友只能自己去打工\n【你】${sample(copywriting.success)}`
      me.currency = round2(me.currency + wages)
      me.value = round2(me.value + up)
      me.data.workAt = game.now + (owner ? cfg.work_slaveowner_cooldown : cfg.work_cooldown) * 1000
      return {
        save: [me],
        result: { kind: 'text', text: `${head}${wages}金币\n当前共有${me.currency}金币\n你的身价提升${up}，现在为${me.value}金币` },
      }
    }

    const lines: WorkLine[] = []
    let share = 0
    for (const s of slaves) {
      const name = nameOf(s)
      const income = randInt(cfg.work_slave_base_min, cfg.work_slave_base_max) + valuePart(s.value, cfg)
      // 十分之一的概率这次打工搞砸了：没收入，身价固定掉一截
      if (randInt(1, 10) === 1) {
        const after = clampValue(s.value - cfg.work_fail_value_loss, cfg)
        const text = sample(copywriting.failure)
          .replace(/\[A\]/g, `【${name}】`)
          .replace(/\[C\]/g, String(s.value))
          .replace(/\[D\]/g, String(after))
        lines.push({ name, work: text, income: '' })
        s.value = after
        continue
      }
      // 成功就分成：主人拿大头，其余进奴隶自己的余额
      const mine = Math.floor(income * cfg.work_owner_share)
      s.currency = round2(s.currency + income - mine)
      s.value = round2(s.value + gain(s, cfg))
      share += mine
      lines.push({ name, work: sample(copywriting.success), income: `${income}金币（你${mine}，他${income - mine}）` })
    }
    const up = gain(me, cfg)
    me.value = round2(me.value + up)

    // 五分之二的概率有一笔开销，主人付（上游扣了没存，还不在报告里）
    const expense = randInt(1, 10) <= 2 ? sample(EXPENSES) : undefined
    const cost = expense?.amount ?? 0
    // 余额见底时这笔开销其实扣不满：净得按余额的真实变动算，报告才对得上
    const before = me.currency
    me.currency = round2(Math.max(0, before + share - cost))
    const wages = round2(me.currency - before)
    me.data.workAt = game.now + cfg.work_cooldown * 1000
    return {
      save: [me, ...slaves],
      result: {
        kind: 'report',
        lines,
        wages,
        expense: expense?.text ?? '',
        balance: me.currency,
        growth: `你的身价提升${up}，现在为${me.value}金币`,
      },
    }
  })

  if (result.kind === 'text') return result.text
  const url = await renderImage(game.ctx, workHtml(result.lines, result.wages, result.expense, result.balance, result.growth))
  if (url) return { image: { url } }
  const body = result.lines.map((l) => `【${l.name}】${l.work}${l.income}`).join('\n')
  const expense = result.expense ? `\n${result.expense}` : ''
  return `群友打工报告\n${body}${expense}\n你本次净得${result.wages}金币（分成 − 开销），当前共有${result.balance}金币\n${result.growth}`
}
