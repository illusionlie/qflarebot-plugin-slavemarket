import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { refundOffers } from '../escrow.js'
import { type Game, type GameReply, noTarget } from '../game.js'
import {
  type Player,
  activeAuction,
  activeOffers,
  bankOf,
  clampValue,
  clearTradeState,
  directValueEnabled,
  liveValue,
  nameOf,
  pendingInterest,
  protectOf,
  round2,
  safeMoney,
  sample,
} from '../model.js'
import { marketHtml, renderImage } from '../render.js'
import { loadGroupPlayers, loadSlaves, poorOf } from '../store.js'
import { CALENDAR_WEEK, hms, hoursMinutes, weekIndex } from '../time.js'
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

const marketUsage = '自由身：/购买奴隶 @群友 或 编号；有主的：/请求购买 编号 价格，或 /强制购买 编号'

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

export const money = (n: number) => n.toFixed(2)

/** 购买冷却还剩多久（毫秒），不用等返回 0 */
export function purchaseCooldownLeft(game: Game, buyer: Player): number {
  if (game.ignoreCd) return 0
  return Math.max(0, game.cfg.purchase_cooldown * 1000 - (game.now - (buyer.data.purchaseAt ?? 0)))
}

export function purchaseCooldownText(left: number): string {
  return `购买冷却中，剩余时间：${hoursMinutes(left)}`
}

/** 「/拍卖奴隶 序号 价格」这类两个参数的解析：一个 @ + 一个数字，或两个数字 */
export function targetAndPrice(tokens: TargetToken[]): { target?: TargetToken; price?: number } {
  const mentions = tokens.filter((t) => t.kind === 'mention')
  const indexes = tokens.filter((t): t is { kind: 'index'; n: number } => t.kind === 'index')
  if (mentions.length > 1) return {}
  if (mentions.length === 1) return { target: mentions[0], price: indexes[0]?.n }
  return { target: indexes[0], price: indexes[1]?.n }
}

/** 目标有主人时的统一提示：直接购买不再放行 */
export function ownedPurchaseHint(cfg: Config): string {
  return [
    '对方已经有主人了，不能直接买走：',
    `向主人求购：/请求购买 @对方 价格（不低于实时身价的 ${round2(cfg.request_min_ratio * 100)}%）`,
    `或者按实时身价的 ${round2(cfg.force_buy_ratio * 100)}% 强制买断：/强制购买 @对方`,
  ].join('\n')
}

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
 * 购买自由身：按交易前的实时身价结算，买方另付手续费进群奖池；被买的人调整基础身价。
 * 目标有主人时不再直接成交，提示走 /请求购买 或 /强制购买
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
    if (slave.id === buyer.id) return { save: [], result: '不可以购买自己捏~' }
    const price = liveValue(slave, cfg)
    const fee = round2(price * cfg.purchase_tax_rate)
    const total = round2(price + fee)
    const slaveName = nameOf(slave)

    if (slave.master === buyer.id) return { save: [], result: '你已经是他的主人了' }
    if (slave.id === buyer.master) return { save: [], result: sample(copywriting.buyMaster) }
    // 有主的人只能走求购或强制购买；这里不写库
    if (slave.master) return { save: [], result: ownedPurchaseHint(cfg) }
    // 贫困线放在「买不起」「冷却中」前面：又贫困又钱不够的人，先让他知道真正卡住自己的是身价
    if (await game.isPoorForTrade(buyer)) {
      return { save: [], result: '你的身价在本群垫底（贫困线），不能购买奴隶，先 /打工 把身价提上去' }
    }
    if (buyer.currency < total) return { save: [], result: `你买不起！需要${money(total)}金币（含手续费${money(fee)}）` }
    const cd = purchaseCooldownLeft(game, buyer)
    if (cd > 0) return { save: [], result: purchaseCooldownText(cd) }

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
    slave.currency = round2(slave.currency + price)
    slave.master = buyer.id
    clearTradeState(slave)

    const spent = `花费了${money(price)}金币（手续费${money(fee)}进群奖池），还剩${money(buyerLeft)}金币`
    // 基础身价已经趴在下限时乘完不变，别写成「上涨」
    const worth =
      slave.value < before
        ? `基础身价下降${money(before)}->${money(slave.value)}`
        : slave.value > before
          ? `基础身价上涨${money(before)}->${money(slave.value)}`
          : `基础身价不变，仍是${money(slave.value)}`

    return {
      save: [buyer, slave],
      checks,
      tax: fee,
      result: `成功购买了${slaveName}！${spent}\n${slaveName}获得了${money(price)}金币，现在拥有${money(slave.currency)}金币，${worth}`,
    }
  }, true)
}

/**
 * 放生奴隶（上游 releaseSlave.js）：解除主仆关系，并按奴隶当时的实时身价返还一部分给主人。
 * 有未处理的求购时先退款清空；正在拍卖的奴隶要先撤拍
 */
export async function release(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], mySlaves(game))
  if (!target) return noTarget(game, '请指定要放生的奴隶：/放生奴隶 序号（发 /我的奴隶 查看序号）或 /放生奴隶 @群友')
  return game.mutate([target, game.userId], async (ps) => {
    const slave = ps.get(target)!
    const me = ps.get(game.userId)!
    if (slave.master !== me.id) return { save: [], result: '你不是该奴隶的主人' }
    if (activeAuction(slave, game.now)) return { save: [], result: '这个奴隶正在拍卖，先 /取消拍卖 再放生' }
    const refund = round2(liveValue(slave, game.cfg) * game.cfg.release_refund_rate)
    const refunded = await refundOffers(game, slave)
    slave.master = ''
    delete slave.data.boughtAt
    clearTradeState(slave)
    const save = refund > 0 ? [slave, me, ...refunded] : [slave, ...refunded]
    if (refund > 0) me.currency = round2(me.currency + refund)
    // 返还按实时身价算，直属人数读完之后变了就重读
    const directCounts = directValueEnabled(game.cfg) && slave.isCurrent ? [{ id: slave.id, count: slave.directCount }] : []
    return {
      save,
      checks: directCounts.length ? { directCounts } : undefined,
      result:
        refund > 0
          ? `成功放生了${nameOf(slave)}，按实时身价的 ${round2(game.cfg.release_refund_rate * 100)}% 返还了你 ${money(refund)} 金币`
          : `成功放生了${nameOf(slave)}`,
    }
  }, true)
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
      // 跑路时把别人挂在你身上的求购退掉，别让买家的冻结跟着一起失踪
      const refunded = await refundOffers(game, me)
      me.master = ''
      delete me.data.boughtAt
      clearTradeState(me)
      const checks = directValueEnabled(cfg) ? { version: owner, directCounts: [{ id: owner.id, count: owner.directCount }] } : { version: owner }
      return {
        save: [me, ...refunded],
        checks,
        result: [`你的主人${nameOf(owner)}身价在本群垫底，你趁机跑路了，现在是自由身${refunded.length ? `（${refunded.length} 笔求购已退回）` : ''}`, free],
      }
    }
    if (activeAuction(me, game.now)) return { save: [], result: '你正在拍卖中，让主人先 /取消拍卖 再赎身' }
    if (activeOffers(me, game.now).length) return { save: [], result: '有人正在求购你，等请求过期或让主人处理后再赎身' }
    // 自己作为买家冻结的求购钱不算可用余额：先退回来再算赎身价，避免报价和支付基准分裂
    const escrow = me.data.escrow
    if (escrow) {
      if (escrow.endsAt > game.now) {
        return { save: [], result: `你有一笔冻结中的求购（剩 ${hms(escrow.endsAt - game.now)}），先 /取消请求 再赎身` }
      }
      me.currency = round2(me.currency + escrow.amount)
      delete me.data.escrow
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
    clearTradeState(me)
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
    const offerBuyerIds = [...new Set(slaves.flatMap((s) => activeOffers(s, now).map((o) => o.buyer)))]
    const offerBuyers = offerBuyerIds.length ? await game.load(offerBuyerIds) : new Map<string, Player>()
    const tradeNote = (s: Player): string => {
      const parts: string[] = []
      const auction = activeAuction(s, now)
      if (auction && auction.seller === game.userId) parts.push(`🔨 拍卖中: ${auction.price} 金币（剩 ${hms(auction.endsAt - now)}）`)
      const offers = activeOffers(s, now)
      if (offers.length) {
        parts.push(
          `📨 求购: ${offers
            .map((o) => `${nameOf(offerBuyers.get(o.buyer) ?? { id: o.buyer, nickname: '' })} 出价 ${o.price}`)
            .join('、')}`,
        )
      }
      return parts.length ? `\n  ${parts.join('；')}` : ''
    }
    lines.push(
      '# 我的奴隶',
      ...slaves
        .slice(0, MY_SLAVES_SHOWN)
        .map((s, i) => `${i + 1}. ${nameOf(s)}  基础身价: ${s.value}  当前身价: ${liveValue(s, cfg)}${tradeNote(s)}`),
    )
    if (slaves.length > MY_SLAVES_SHOWN) lines.push(`…还有 ${slaves.length - MY_SLAVES_SHOWN} 个没列出`)
    lines.push('序号可用于 /训练、/放生奴隶、/参加排位赛、/决斗')
    if (slaves.some((s) => activeAuction(s, now) || activeOffers(s, now).length)) {
      lines.push('拍卖、求购可发 /拍卖列表、/购买请求 处理')
    }
  }
  return lines.join('\n')
}

/**
 * 强制购买：不看主人同不同意，按实时身价的倍数直接买断。
 * 有拍卖/求购的话一起清掉，求购的冻结退给买家
 */
export async function forceBuy(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], async () => marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg)))
  if (!target) return noTarget(game, '请 @ 要强制购买的群友，或者发 /强制购买 市场编号')
  if (target === game.session.botId) return '不可以购买我捏~'
  if (target === game.userId) return '不可以购买自己捏~'

  return game.mutate([game.userId, target], async (ps) => {
    const buyer = ps.get(game.userId)!
    const slave = ps.get(target)!
    const cfg = game.cfg
    if (slave.id === buyer.id) return { save: [], result: '不可以购买自己捏~' }
    if (slave.master === buyer.id) return { save: [], result: '你已经是他的主人了' }
    if (slave.id === buyer.master) return { save: [], result: sample(copywriting.buyMaster) }
    if (!slave.master) return { save: [], result: '对方是自由身，直接 /购买奴隶 就行，不用强制购买' }
    if (await game.isPoorForTrade(buyer)) {
      return { save: [], result: '你的身价在本群垫底（贫困线），不能购买奴隶，先 /打工 把身价提上去' }
    }
    // 买家自己可能挂着一笔针对这个奴隶的求购：先解冻，钱才够强制购买。
    // 后面任何一步失败都不会写库，冻结还在；成功时这一份 buyer 只会在 save 里出现一次
    const selfEscrow = buyer.data.escrow
    if (selfEscrow && selfEscrow.target === slave.id) {
      buyer.currency = round2(buyer.currency + selfEscrow.amount)
      delete buyer.data.escrow
    }
    const price = round2(liveValue(slave, cfg) * cfg.force_buy_ratio)
    const fee = round2(price * cfg.purchase_tax_rate)
    const total = round2(price + fee)
    if (!(price > 0) || ![price, fee, total].every(safeMoney)) {
      return { save: [], result: '强制购买的价格配置不合规，请找管理员调整' }
    }
    if (buyer.currency < total) return { save: [], result: `你买不起！强制购买需要${money(total)}金币（含手续费${money(fee)}）` }
    const cd = purchaseCooldownLeft(game, buyer)
    if (cd > 0) return { save: [], result: purchaseCooldownText(cd) }

    const owner = (await game.load([slave.master])).get(slave.master)!
    const refunded = await refundOffers(game, slave, new Set([buyer.id]))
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
    const bonus = round2(price / 10)
    slave.currency = round2(slave.currency + bonus)
    slave.master = buyer.id
    clearTradeState(slave)
    owner.currency = round2(owner.currency + price)

    const spent = `花费了${money(price)}金币（手续费${money(fee)}进群奖池），还剩${money(buyerLeft)}金币`
    const worth =
      slave.value < before
        ? `基础身价下降${money(before)}->${money(slave.value)}`
        : slave.value > before
          ? `基础身价上涨${money(before)}->${money(slave.value)}`
          : `基础身价不变，仍是${money(slave.value)}`
    const slaveName = nameOf(slave)
    const ownerName = nameOf(owner)
    return {
      save: [buyer, slave, owner, ...refunded],
      checks,
      tax: fee,
      result: `强制买下了${slaveName}！${spent}\n${ownerName}获得了${money(price)}金币，现在拥有${money(owner.currency)}金币\n${slaveName}额外获得了${money(bonus)}金币，现在拥有${money(slave.currency)}金币，${worth}`,
    }
  }, true)
}
