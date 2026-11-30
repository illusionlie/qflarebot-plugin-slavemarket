import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { type Game, type GameReply, noTarget } from '../game.js'
import { type Player, bankOf, clampValue, nameOf, pendingInterest, protectOf, round2, sample } from '../model.js'
import { marketHtml, renderImage } from '../render.js'
import { loadGroupPlayers, loadSlaves, poorOf } from '../store.js'
import { CALENDAR_WEEK, hoursMinutes, weekIndex } from '../time.js'
import type { TargetToken } from '../targets.js'
import { amount } from '../text.js'

/** 市场顶部的提示行：文字版和图片版共用。贫困线关着（poverty_count = 0）就别提它 */
const marketTip = (cfg: Config) =>
  ['按编号购买', cfg.purchase_tax_rate > 0 ? `手续费 ${round2(cfg.purchase_tax_rate * 100)}% 进群奖池` : '', cfg.poverty_count > 0 ? '⚠贫困线的人不能购买奴隶' : '']
    .filter(Boolean)
    .join(' · ')

/** 市场的排序：身价从高到低。编号就是这个顺序里的位置，/购买奴隶 编号 用的也是它 */
export function marketOrder(players: Player[]): Player[] {
  return [...players].sort((a, b) => b.value - a.value || a.id.localeCompare(b.id))
}

/** 编号或 @ → openid。编号在 `list` 里找（市场或「我的奴隶」），越界返回 undefined */
export async function resolveTarget(token: TargetToken | undefined, list: () => Promise<Player[]>): Promise<string | undefined> {
  if (!token) return undefined
  if (token.kind === 'mention') return token.id
  return (await list())[token.n - 1]?.id
}

export function mySlaves(game: Game): () => Promise<Player[]> {
  return () => loadSlaves(game.db, game.groupId, game.userId, game.group.season, game.cfg)
}

/** 奴隶市场（上游 slaveList.js）：本群所有人按身价排好，前 market_limit 个出图；贫困线的人标出来 */
export async function market(game: Game): Promise<GameReply> {
  const all = marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg))
  // 全群玩家已经都在内存里，贫困线直接算，不多查一次
  const poor = poorOf(all, game.cfg)
  const byId = new Map(all.map((p) => [p.id, p]))
  const masterName = (p: Player) => {
    if (!p.master) return ''
    const m = byId.get(p.master)
    return m ? nameOf(m) : nameOf({ id: p.master, nickname: '' })
  }
  const shown = all.slice(0, game.cfg.market_limit)
  if (!shown.length) return '奴隶市场 · 暂无列表\n发送 /打工 开始赚金币'
  const rows = shown.map((p) => ({ id: p.id, name: nameOf(p), value: p.value, master: masterName(p), poor: poor.has(p.id) }))
  const tip = marketTip(game.cfg)
  const url = await renderImage(game.ctx, marketHtml(game.session.botId, rows, all.length - shown.length, tip))
  if (url) return { image: { url } }
  const lines = rows.map((r, i) => `${i + 1}. ${r.name} · 身价 ${amount(r.value)} 金币 · ${r.master ? `主人 ${r.master}` : '自由身'}${r.poor ? ' · 贫困' : ''}`)
  return [
    '奴隶市场 · 玩家列表',
    `共 ${all.length} 人 · 显示 ${shown.length} 人`,
    tip,
    '',
    ...lines,
    ...(all.length > shown.length ? [`…另有 ${all.length - shown.length} 人未列出`] : []),
    '',
    '用法：/购买奴隶 编号',
  ].join('\n')
}

/**
 * 购买奴隶（上游 purchaseSlaves.js）：目标是 @群友 或市场编号。价格 = 身价，买方另付手续费进群奖池；
 * 被买的人身价下降；钱全给被买的人（有主的话给原主人，被买的人额外得十分之一）
 */
export async function purchase(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], async () => marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg)))
  if (!target) return noTarget(game, '购买奴隶 · 未找到目标\n用法：/购买奴隶 编号 或 /购买奴隶 @群友\n发送 /奴隶市场 查看编号')
  if (target === game.session.botId) return '购买奴隶 · 无法购买\n不能购买机器人'
  if (target === game.userId) return '购买奴隶 · 无法购买\n不能购买自己'

  return game.mutate([game.userId, target], async (ps) => {
    const buyer = ps.get(game.userId)!
    const slave = ps.get(target)!
    const cfg = game.cfg
    const price = round2(slave.value)
    const fee = round2(price * cfg.purchase_tax_rate)
    const total = round2(price + fee)
    const slaveName = nameOf(slave)

    if (slave.master === buyer.id) return { save: [], result: `购买奴隶 · 无需购买\n${slaveName} 已在你名下` }
    // 贫困线放在「买不起」「冷却中」前面：又贫困又钱不够的人，先让他知道真正卡住自己的是身价
    if ((await game.poorSet(buyer.value)).has(buyer.id)) {
      return { save: [], result: '购买奴隶 · 未达到购买条件\n你的身价落在本群贫困线范围内，先发送 /打工 提升身价' }
    }
    if (buyer.currency < total) return { save: [], result: `购买奴隶 · 余额不足\n需支付 ${amount(total)} 金币（含手续费 ${amount(fee)} 金币）` }
    const cd = cfg.purchase_cooldown * 1000
    const since = game.now - (buyer.data.purchaseAt ?? 0)
    if (!game.ignoreCd && since < cd) return { save: [], result: `购买奴隶 · 冷却中\n剩余 ${hoursMinutes(cd - since)}` }
    if (slave.id === buyer.master) return { save: [], result: `购买奴隶 · 无法购买\n${sample(copywriting.buyMaster)}` }

    const buyerLeft = round2(buyer.currency - total)
    buyer.currency = buyerLeft
    buyer.data.purchaseAt = game.now
    const before = slave.value
    slave.value = clampValue(slave.value * (1 + cfg.purchase_value_change), cfg)
    slave.data.boughtAt = game.now

    const summary = `共支付 ${amount(total)} 金币 · 余额 ${amount(buyerLeft)} 金币`
    const spent = `成交价 ${amount(price)} 金币 · 手续费 ${amount(fee)} 金币进群奖池`
    // 身价已经趴在下限时乘完不变，别写成「上涨」
    const worth =
      slave.value < before
        ? `身价下降 · ${amount(before)} → ${amount(slave.value)} 金币`
        : slave.value > before
          ? `身价上涨 · ${amount(before)} → ${amount(slave.value)} 金币`
          : `身价不变 · ${amount(slave.value)} 金币`

    if (!slave.master) {
      slave.currency = round2(slave.currency + price)
      slave.master = buyer.id
      return {
        save: [buyer, slave],
        tax: fee,
        result: [
          '购买奴隶 · 成功',
          `已购买 ${slaveName} · ${summary}`,
          '',
          spent,
          `${slaveName} 收到 ${amount(price)} 金币 · 余额 ${amount(slave.currency)} 金币`,
          worth,
        ].join('\n'),
      }
    }

    // 从别人手里买：钱给原主人，被买的人额外得十分之一（上游文案这么写，代码却给了全额，按文案改）
    const owner = (await game.load([slave.master])).get(slave.master)!
    owner.currency = round2(owner.currency + price)
    const bonus = round2(price / 10)
    slave.currency = round2(slave.currency + bonus)
    slave.master = buyer.id
    const ownerName = nameOf(owner)
    return {
      save: [buyer, slave, owner],
      tax: fee,
      result: [
        '购买奴隶 · 成功',
        `从 ${ownerName} 手中买下 ${slaveName} · ${summary}`,
        '',
        spent,
        `原主人 ${ownerName} 收到 ${amount(price)} 金币 · 余额 ${amount(owner.currency)} 金币`,
        `${slaveName} 额外收到 ${amount(bonus)} 金币 · 余额 ${amount(slave.currency)} 金币`,
        worth,
      ].join('\n'),
    }
  })
}

/** 放生奴隶（上游 releaseSlave.js）：只改奴隶那一行 */
export async function release(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], mySlaves(game))
  if (!target) return noTarget(game, '放生奴隶 · 未找到目标\n用法：/放生奴隶 编号 或 /放生奴隶 @群友\n发送 /我的奴隶 查看编号')
  return game.mutate([target], (ps) => {
    const slave = ps.get(target)!
    if (slave.master !== game.userId) return { save: [], result: '放生奴隶 · 无法放生\n只能放生自己名下的奴隶' }
    slave.master = ''
    delete slave.data.boughtAt
    return { save: [slave], result: `放生奴隶 · 成功\n${nameOf(slave)} 恢复自由身` }
  })
}

/**
 * 赎身（上游 BuyBackSelf.js）：身价 × (1 + 溢价) 买回自己，多付的部分进群奖池，主人实得身价 × 倍数；
 * 赎身后身价上涨。冷却、每周次数、按自然周清零的规则不变
 */
export async function buyBack(game: Game): Promise<GameReply> {
  return game.mutate<string>([game.userId], async (ps) => {
    const me = ps.get(game.userId)!
    const cfg = game.cfg
    if (!me.master) return { save: [], result: '赎身 · 无需赎身\n你已经是自由身' }
    const price = round2(me.value * (1 + cfg.buyback_premium_rate))
    if (me.currency < price) return { save: [], result: `赎身 · 余额不足\n需要 ${amount(price)} 金币` }

    // 次数按自然周算（上游要求「不同周且超过 7 天」才清零，周日用完次数、下周一还是赎不了）
    const week = weekIndex(game.now, CALENDAR_WEEK)
    const times = me.data.buyBackWeek === week ? (me.data.buyBackTimes ?? 0) : 0
    if (times >= cfg.buyback_max_times) return { save: [], result: '赎身 · 已达本周上限\n下周可再赎身' }
    const remaining = cfg.buyback_cooldown * 1000 - (game.now - (me.data.buyBackAt ?? 0))
    if (!game.ignoreCd && remaining > 0) return { save: [], result: `赎身 · 冷却中\n剩余 ${hoursMinutes(remaining)}` }

    const owner = (await game.load([me.master])).get(me.master)!
    // 主人的份封顶在赎身价：倍数被配得比溢价还高时，不能凭空多出钱来
    const masterGets = Math.min(price, round2(me.value * cfg.buyback_master_rate))
    const toPool = round2(price - masterGets)
    me.currency = round2(me.currency - price)
    me.value = round2(me.value * (1 + cfg.buyback_value_bonus))
    me.master = ''
    delete me.data.boughtAt
    me.data.buyBackAt = game.now
    me.data.buyBackTimes = times + 1
    me.data.buyBackWeek = week
    owner.currency = round2(owner.currency + masterGets)

    return {
      save: [me, owner],
      tax: toPool,
      result: [
        '赎身 · 成功',
        `已恢复自由身 · 支付 ${amount(price)} 金币`,
        `当前身价 ${amount(me.value)} 金币 · 余额 ${amount(me.currency)} 金币`,
        '',
        `原主人 ${nameOf(owner)} 收到 ${amount(masterGets)} 金币 · 余额 ${amount(owner.currency)} 金币`,
        `群奖池收到 ${amount(toPool)} 金币`,
      ].join('\n'),
    }
  })
}

const MY_SLAVES_SHOWN = 50

/** 我的奴隶（上游 mySlave.js，原来是合并转发）：序号给 /训练、/放生奴隶、/参加排位赛、/决斗 用 */
export async function mySlaveList(game: Game): Promise<GameReply> {
  const me = (await game.load([game.userId])).get(game.userId)!
  const slaves = await mySlaves(game)()
  const master = me.master ? nameOf((await game.load([me.master])).get(me.master)!) : '无'
  const bank = bankOf(me, game.cfg, game.now)
  const lines = [
    '我的奴隶 · 概览',
    `余额 ${amount(me.currency)} 金币 · 身价 ${amount(me.value)} 金币`,
    `名下 ${slaves.length} 人 · 主人 ${master}`,
    '',
    `信用 Lv.${bank.level} · 防盗率 ${round2(protectOf(bank, game.cfg) * 100)}%`,
    `可领利息 ${amount(pendingInterest(bank, game.cfg, game.now))} 金币`,
  ]
  // 真跑到这一行时，名下的奴隶已经被命令外壳放跑了（game.ts 的 enforcePoverty），所以只说不能购买
  if ((await game.poorSet(me.value)).has(game.userId)) lines.push('你的身价落在本群贫困线范围内，不能购买奴隶')
  lines.push('')
  if (!slaves.length) {
    lines.push('你还没有奴隶')
  } else {
    lines.push(
      '名下名单',
      ...slaves.slice(0, MY_SLAVES_SHOWN).map((s, i) => `${i + 1}. ${nameOf(s)} · 身价 ${amount(s.value)} 金币`),
    )
    if (slaves.length > MY_SLAVES_SHOWN) lines.push(`…另有 ${slaves.length - MY_SLAVES_SHOWN} 人未列出`)
    lines.push('', '编号可用于 /训练、/放生奴隶、/参加排位赛、/决斗')
  }
  return lines.join('\n')
}
