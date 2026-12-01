import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { type Game, type GameReply, noTarget } from '../game.js'
import { type Player, bankOf, clampValue, directValueEnabled, liveValue, nameOf, pendingInterest, protectOf, round2, sample } from '../model.js'
import { marketHtml, renderImage } from '../render.js'
import { loadGroupPlayers, loadSlaves, poorOf } from '../store.js'
import { CALENDAR_WEEK, hoursMinutes, weekIndex } from '../time.js'
import type { TargetToken } from '../targets.js'

const marketPricing = '编号按基础身价从高到低排 · 显示当前身价，按购买时的当前身价结算'

/** 图文共用市场提醒。手续费或贫困线关着，就不提示对应规则 */
const marketTip = (cfg: Config) =>
  [
    cfg.purchase_tax_rate > 0 ? `另付 ${round2(cfg.purchase_tax_rate * 100)}% 手续费进群奖池` : '',
    cfg.poverty_count > 0 ? '⚠贫困线的人不能购买奴隶' : '',
  ]
    .filter(Boolean)
    .join(' · ')

const marketUsage = '按编号购买：/购买奴隶 编号；也可 /购买奴隶 @群友'

/** 编号按基础身价降序、同价按 openid 排；市场展示和按编号购买共用此顺序 */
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

const money = (n: number) => n.toFixed(2)

/** 奴隶市场保留旧期玩家；编号不变，但贫困线只看本期玩家 */
export async function market(game: Game): Promise<GameReply> {
  const all = marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg))
  // 全群玩家已经都在内存里，贫困线直接算，不多查一次
  const poor = poorOf(all.filter((p) => p.isCurrent), game.cfg)
  const byId = new Map(all.map((p) => [p.id, p]))
  const masterName = (p: Player) => {
    if (!p.master) return ''
    const m = byId.get(p.master)
    return m ? nameOf(m) : nameOf({ id: p.master, nickname: '' })
  }
  const shown = all.slice(0, game.cfg.market_limit)
  if (!shown.length) return '市场里还没有人，先 /打工 赚点金币吧'
  const rows = shown.map((p) => ({ id: p.id, name: nameOf(p), base: p.value, quote: liveValue(p, game.cfg), master: masterName(p), poor: poor.has(p.id) }))
  const tip = marketTip(game.cfg)
  const url = await renderImage(game.ctx, marketHtml(game.session.botId, rows, all.length - shown.length, tip ? `${marketPricing} · ${tip}` : marketPricing, marketUsage))
  if (url) return { image: { url } }
  const lines = rows.map((r, i) => {
    const delta = round2(r.quote - r.base)
    return `${i + 1}. ${r.name}  💰${r.quote} (${delta > 0 ? '+' : ''}${delta})${r.poor ? ' ⚠贫困' : ''}  👑${r.master || '自由身'}`
  })
  if (all.length > shown.length) lines.push(`…还有 ${all.length - shown.length} 人没列出`)
  return ['✨ 奴隶市场 ✨', marketPricing, ...(tip ? [tip] : []), ...lines, marketUsage].join('\n')
}

/**
 * 购买奴隶：按交易前的实时身价结算，买方另付手续费进群奖池；
 * 被买的人调整基础身价。钱全给被买的人（有主的话给原主人，被买的人额外得十分之一）
 */
export async function purchase(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], async () => marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg)))
  if (!target) return noTarget(game, '请 @ 要购买的群友，或者发 /购买奴隶 市场编号（发 /奴隶市场 查看编号）')
  if (target === game.session.botId) return '不可以购买我捏~'
  if (target === game.userId) return '不可以购买自己捏~'

  return game.mutate([game.userId, target], async (ps) => {
    const buyer = ps.get(game.userId)!
    const slave = ps.get(target)!
    const cfg = game.cfg
    // CAS 重试会重新读取玩家；每次都用本次交易前的同一份报价结算
    const price = liveValue(slave, cfg)
    const fee = round2(price * cfg.purchase_tax_rate)
    const total = round2(price + fee)
    const slaveName = nameOf(slave)

    if (slave.master === buyer.id) return { save: [], result: '你已经是他的主人了' }
    // 贫困线放在「买不起」「冷却中」前面：又贫困又钱不够的人，先让他知道真正卡住自己的是身价
    if (await game.isPoorForTrade(buyer)) {
      return { save: [], result: '你的身价在本群垫底（贫困线），不能购买奴隶，先 /打工 把身价提上去' }
    }
    if (buyer.currency < total) return { save: [], result: `你买不起！需要${money(total)}金币（含手续费${money(fee)}）` }
    const cd = cfg.purchase_cooldown * 1000
    const since = game.now - (buyer.data.purchaseAt ?? 0)
    if (!game.ignoreCd && since < cd) return { save: [], result: `购买冷却中，剩余时间：${hoursMinutes(cd - since)}` }
    if (slave.id === buyer.master) return { save: [], result: sample(copywriting.buyMaster) }

    // 只校验用到的当期直系人数；非当期玩家按新人价计，已有的行版本校验会捕捉建档。
    const directCounts: { id: string; count: number }[] = []
    if (directValueEnabled(cfg)) {
      if (slave.isCurrent) directCounts.push({ id: slave.id, count: slave.directCount })
      if (buyer.isCurrent && cfg.poverty_count > 0) directCounts.push({ id: buyer.id, count: buyer.directCount })
    }
    const checks = directCounts.length ? { directCounts } : undefined
    const buyerLeft = round2(buyer.currency - total)
    buyer.currency = buyerLeft
    buyer.data.purchaseAt = game.now
    const before = slave.value
    slave.value = clampValue(slave.value * (1 + cfg.purchase_value_change), cfg)
    slave.data.boughtAt = game.now

    const spent = `花费了${money(price)}金币（手续费${money(fee)}进群奖池），还剩${money(buyerLeft)}金币`
    // 基础身价已经趴在下限时乘完不变，别写成「上涨」
    const worth =
      slave.value < before
        ? `基础身价下降${money(before)}->${money(slave.value)}`
        : slave.value > before
          ? `基础身价上涨${money(before)}->${money(slave.value)}`
          : `基础身价不变，仍是${money(slave.value)}`

    if (!slave.master) {
      slave.currency = round2(slave.currency + price)
      slave.master = buyer.id
      return {
        save: [buyer, slave],
        checks,
        tax: fee,
        result: `成功购买了${slaveName}！${spent}\n${slaveName}获得了${money(price)}金币，现在拥有${money(slave.currency)}金币，${worth}`,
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
      checks,
      tax: fee,
      result: `成功从${ownerName}那里购买了${slaveName}！${spent}\n${ownerName}获得了${money(price)}金币，现在拥有${money(owner.currency)}金币\n${slaveName}额外获得了${money(bonus)}金币，现在拥有${money(slave.currency)}金币，${worth}`,
    }
  }, true)
}

/** 放生奴隶（上游 releaseSlave.js）：只改奴隶那一行 */
export async function release(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], mySlaves(game))
  if (!target) return noTarget(game, '请指定要放生的奴隶：/放生奴隶 序号（发 /我的奴隶 查看序号）或 /放生奴隶 @群友')
  return game.mutate([target], (ps) => {
    const slave = ps.get(target)!
    if (slave.master !== game.userId) return { save: [], result: '你不是该奴隶的主人' }
    slave.master = ''
    delete slave.data.boughtAt
    return { save: [slave], result: `成功放生了${nameOf(slave)}` }
  })
}

/**
 * 赎身：按赎身前的实时身价乘以溢价倍率结算，主人实得实时身价 × 倍数，余款进群奖池。
 * 赎身后基础身价上涨。冷却、每周次数、按自然周清零的规则不变
 */
export async function buyBack(game: Game): Promise<GameReply> {
  return game.mutate<string | string[]>([game.userId], async (ps) => {
    const me = ps.get(game.userId)!
    const cfg = game.cfg
    const free = '你还没有主人，不需要赎身'
    if (!me.master) return { save: [], result: free }
    const owner = (await (cfg.poverty_count > 0 ? game.loadValued([me.master]) : game.load([me.master]))).get(me.master)!
    if (await game.isPoorForTrade(owner)) {
      // 主人可能刚跌入贫困线：沿用免费跑路，不扣款、不消耗赎身次数。
      me.master = ''
      delete me.data.boughtAt
      const checks = directValueEnabled(cfg) ? { version: owner, directCounts: [{ id: owner.id, count: owner.directCount }] } : { version: owner }
      return { save: [me], checks, result: [`你的主人${nameOf(owner)}身价在本群垫底，你趁机跑路了，现在是自由身`, free] }
    }
    const quote = liveValue(me, cfg)
    const price = round2(quote * (1 + cfg.buyback_premium_rate))
    if (me.currency < price) return { save: [], result: `你买不起自己！需要${price}金币` }

    // 次数按自然周算（上游要求「不同周且超过 7 天」才清零，周日用完次数、下周一还是赎不了）
    const week = weekIndex(game.now, CALENDAR_WEEK)
    const times = me.data.buyBackWeek === week ? (me.data.buyBackTimes ?? 0) : 0
    if (times >= cfg.buyback_max_times) return { save: [], result: '本周赎身次数已达上限，请下周再试' }
    const remaining = cfg.buyback_cooldown * 1000 - (game.now - (me.data.buyBackAt ?? 0))
    if (!game.ignoreCd && remaining > 0) return { save: [], result: `赎身冷却中，剩余时间：${hoursMinutes(remaining)}` }

    // 主人的份封顶在赎身价：倍数被配得比溢价还高时，不能凭空多出钱来
    const masterGets = Math.min(price, round2(quote * cfg.buyback_master_rate))
    const toPool = round2(price - masterGets)
    const directCounts = [{ id: me.id, count: me.directCount }]
    if (cfg.poverty_count > 0 && owner.isCurrent) directCounts.push({ id: owner.id, count: owner.directCount })
    const checks = directValueEnabled(cfg) ? { directCounts } : undefined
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
      checks,
      tax: toPool,
      result: `成功以${price}金币买回了自己！\n现在你的身价是${me.value}金币（基础身价）\n你支付的${price}金币中，${masterGets}金币归${nameOf(owner)}（现在拥有${owner.currency}金币），${toPool}金币进了群奖池\n你现在拥有${me.currency}金币`,
    }
  }, true)
}

const MY_SLAVES_SHOWN = 50

/** 我的奴隶（上游 mySlave.js，原来是合并转发）：序号给 /训练、/放生奴隶、/参加排位赛、/决斗 用 */
export async function mySlaveList(game: Game): Promise<GameReply> {
  const { cfg, now } = game
  const me = (await game.load([game.userId])).get(game.userId)!
  const slaves = await loadSlaves(game.db, game.groupId, game.userId, game.group.season, cfg, directValueEnabled(cfg))
  // 身价里的直属人数与回复里的名单来自同一次读取。
  if (me.isCurrent) me.directCount = slaves.length
  const master = me.master ? nameOf((await game.load([me.master])).get(me.master)!) : '无'
  const bank = bankOf(me, cfg, now)
  const lines = [
    '# 基础信息',
    `金币: ${me.currency}`,
    `基础身价: ${me.value}`,
    `当前身价: ${liveValue(me, cfg)}`,
    `拥有奴隶数量: ${slaves.length}`,
    `主人: ${master}`,
    `信用等级: Lv.${bank.level}（防盗率 ${round2(protectOf(bank, cfg) * 100)}%）`,
    `可领利息: ${pendingInterest(bank, cfg, now)}金币`,
  ]
  // 真跑到这一行时，名下的奴隶已经被命令外壳放跑了（game.ts 的 enforcePoverty），所以只说不能购买
  if ((await game.poorSetFor(me)).has(game.userId)) lines.push('⚠ 你的身价在本群垫底（贫困线）：不能购买奴隶')
  if (!slaves.length) {
    lines.push('你还没有奴隶')
  } else {
    lines.push(
      '# 我的奴隶',
      ...slaves.slice(0, MY_SLAVES_SHOWN).map((s, i) => `${i + 1}. ${nameOf(s)}  基础身价: ${s.value}  当前身价: ${liveValue(s, cfg)}`),
    )
    if (slaves.length > MY_SLAVES_SHOWN) lines.push(`…还有 ${slaves.length - MY_SLAVES_SHOWN} 个没列出`)
    lines.push('序号可用于 /训练、/放生奴隶、/参加排位赛、/决斗')
  }
  return lines.join('\n')
}
