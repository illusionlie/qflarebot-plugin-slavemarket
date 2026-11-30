import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { type Game, type GameReply } from '../game.js'
import { type Player, clampValue, nameOf, randInt, round2, sample } from '../model.js'
import { type WorkLine, renderImage, workHtml } from '../render.js'
import { amount } from '../text.js'
import { everyText, hms } from '../time.js'
import { mySlaves } from './trade.js'

type WorkDetail =
  | { name: string; story: string; income: number; mine: number }
  | { name: string; story: string; before: number; after: number }

type WorkResult =
  | { kind: 'text'; text: string }
  | {
      kind: 'report'
      lines: WorkLine[]
      wages: number
      expense: string
      expenseAmount: number
      expensePaid: number
      balance: number
      growth: string
      textDetails: WorkDetail[]
      valueGain: number
      currentValue: number
    }

const workGrowthText = (up: number, value: number) =>
  `身价 ${up > 0 ? '+' : ''}${amount(up)} 金币 · 当前身价 ${amount(value)} 金币`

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

/** 打工（上游 work.js）：没奴隶自己打工，有奴隶派奴隶去。每次打工都涨身价，这是身价的主要来源 */
export async function work(game: Game): Promise<GameReply> {
  const result = await game.mutate<WorkResult>([game.userId], async (ps) => {
    const me = ps.get(game.userId)!
    const cfg = game.cfg
    const next = me.data.workAt ?? 0
    if (!game.ignoreCd && game.now < next) {
      // 冷却按身份说：尊贵的奴隶主走的是 60 秒那一档
      const every = cfg.slaveowner_users.includes(me.id) ? cfg.work_slaveowner_cooldown : cfg.work_cooldown
      return { save: [], result: { kind: 'text', text: `打工 · 冷却中\n剩余 ${hms(next - game.now)} · 每${everyText(every)}可打工一次` } }
    }

    const slaves = await mySlaves(game)()
    if (!slaves.length) {
      // 尊贵的奴隶主（Bot 主人）没奴隶时保持上游的算法：收入高得多，冷却也短
      const owner = cfg.slaveowner_users.includes(me.id)
      const wages = owner
        ? randInt(100, 2000) + randInt(Math.floor(me.value / 10), Math.floor(me.value / 5))
        : randInt(cfg.work_base_min, cfg.work_base_max) + valuePart(me.value, cfg)
      const up = gain(me, cfg)
      const story = owner ? sample(copywriting.slaveowner) : sample(copywriting.success)
      me.currency = round2(me.currency + wages)
      me.value = round2(me.value + up)
      me.data.workAt = game.now + (owner ? cfg.work_slaveowner_cooldown : cfg.work_cooldown) * 1000
      return {
        save: [me],
        result: {
          kind: 'text',
          text: [
            '打工 · 自己打工',
            `收入 ${amount(wages)} 金币 · 余额 ${amount(me.currency)} 金币`,
            workGrowthText(up, me.value),
            '',
            `${owner ? '尊贵的奴隶主 · 您' : '你'}${story}${amount(wages)} 金币`,
          ].join('\n'),
        },
      }
    }

    const lines: WorkLine[] = []
    const textDetails: WorkDetail[] = []
    let share = 0
    for (const s of slaves) {
      const name = nameOf(s)
      const income = randInt(cfg.work_slave_base_min, cfg.work_slave_base_max) + valuePart(s.value, cfg)
      // 十分之一的概率这次打工搞砸了：没收入，身价固定掉一截
      if (randInt(1, 10) === 1) {
        const after = clampValue(s.value - cfg.work_fail_value_loss, cfg)
        const story = sample(copywriting.failure)
        const text = story
          .replace(/\[A\]/g, `【${name}】`)
          .replace(/\[C\]/g, String(s.value))
          .replace(/\[D\]/g, String(after))
        lines.push({ name, work: text, income: '' })
        textDetails.push({ name, story, before: s.value, after })
        s.value = after
        continue
      }
      // 成功就分成：主人拿大头，其余进奴隶自己的余额
      const mine = Math.floor(income * cfg.work_owner_share)
      s.currency = round2(s.currency + income - mine)
      s.value = round2(s.value + gain(s, cfg))
      share += mine
      const story = sample(copywriting.success)
      lines.push({ name, work: story, income: `${income}金币（你${mine}，他${income - mine}）` })
      textDetails.push({ name, story, income, mine })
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
        expenseAmount: cost,
        expensePaid: round2(share - wages),
        balance: me.currency,
        growth: `你的身价提升${up}，现在为${me.value}金币`,
        textDetails,
        valueGain: up,
        currentValue: me.value,
      },
    }
  })

  if (result.kind === 'text') return result.text
  const url = await renderImage(game.ctx, workHtml(result.lines, result.wages, result.expense, result.balance, result.growth))
  if (url) return { image: { url } }
  const details = result.textDetails.map((line, i) => {
    const label = `${i + 1}. ${line.name}`
    if ('income' in line) {
      return `${label} · ${line.story}${amount(line.income)} 金币\n分成 · 你 ${amount(line.mine)} 金币 · 对方 ${amount(line.income - line.mine)} 金币`
    }
    const story = line.story
      .replace(/\[A\]/g, () => `【${line.name}】`)
      .replace(/\[C\]/g, amount(line.before))
      .replace(/\[D\]/g, amount(line.after))
    return `${label} · 无收入\n${story}`
  })
  return [
    '打工 · 群友结算',
    `本次${result.wages < 0 ? '净亏' : '净得'} ${amount(Math.abs(result.wages))} 金币 · 余额 ${amount(result.balance)} 金币`,
    workGrowthText(result.valueGain, result.currentValue),
    ...(result.expense ? [`开销 · 实扣 ${amount(result.expensePaid)} 金币${result.expensePaid < result.expenseAmount ? `（原价 ${amount(result.expenseAmount)} 金币）` : ''}`] : []),
    '',
    ...details,
  ].join('\n')
}
