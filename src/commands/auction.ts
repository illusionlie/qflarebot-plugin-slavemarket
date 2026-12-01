import { type ButtonInput, type OutgoingMessage, button, keyboard } from '@qqbot/sdk'
import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { refundOffers } from '../escrow.js'
import { type Game, type GameReply, noTarget, runGame } from '../game.js'
import {
  type Auction,
  type Player,
  activeAuction,
  activeOffers,
  clampValue,
  clearTradeState,
  directValueEnabled,
  liveValue,
  nameOf,
  round2,
  safeMoney,
  sample,
} from '../model.js'
import { loadGroupPlayers } from '../store.js'
import { hms } from '../time.js'
import type { TargetToken } from '../targets.js'
import { TRADE_BUTTON_IDS } from './tradeIds.js'
import {
  marketOrder,
  money,
  mySlaves,
  purchaseCooldownLeft,
  purchaseCooldownText,
  resolveTarget,
  targetAndPrice,
} from './trade.js'

const pct = (rate: number) => `${round2(rate * 100)}%`
const MAX_LISTINGS_SHOWN = 5
/** 文字版最多逐条列这么多；再多就把剩余编号压成一行，别顶到 QQ 的 markdown 长度上限 */
const MAX_LISTINGS_TEXT = 15

/** 拍卖挂价的合法区间：按挂出时的实时身价算，价格取整到金币 */
export function auctionRange(live: number, cfg: Config): { low: number; high: number } {
  return {
    low: Math.ceil(round2(live * cfg.auction_min_ratio)),
    high: Math.floor(round2(live * cfg.auction_max_ratio)),
  }
}

/**
 * 按钮数据 `auc:<奴隶 openid>:<过期时刻>:<群 openid 后 6 位>`。
 * QQ 的按钮 data 长度有限，价格、卖家都从奴隶行上的拍卖状态读，别塞进载荷
 */
function auctionData(targetId: string, endsAt: number, groupSuffix: string): string {
  return `auc:${targetId}:${endsAt}:${groupSuffix}`
}

interface AuctionButtonData {
  target: string
  endsAt: number
  groupSuffix: string
}

function parseAuctionData(data: string): AuctionButtonData | undefined {
  if (typeof data !== 'string') return undefined
  const [kind, target, endsText, groupSuffix, extra] = data.split(':')
  if (kind !== 'auc' || extra !== undefined || !target || !groupSuffix) return undefined
  const endsAt = Number(endsText)
  if (!Number.isSafeInteger(endsAt) || endsAt <= 0) return undefined
  return { target, endsAt, groupSuffix }
}

function worthText(before: number, after: number): string {
  return after < before
    ? `基础身价下降${money(before)}->${money(after)}`
    : after > before
      ? `基础身价上涨${money(before)}->${money(after)}`
      : `基础身价不变，仍是${money(after)}`
}

/**
 * 挂拍：卖家给自己的奴隶定价（实时身价的区间内），发一张全群可见的按钮卡片。
 * 卡片只写奴隶那一行，5 分钟内没人点就作废
 */
export async function listAuction(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const { target: token, price } = targetAndPrice(tokens)
  if (!token || price === undefined) {
    return '用法：/拍卖奴隶 我的奴隶序号 价格（价格须在实时身价的区间内，发 /我的奴隶 查看序号）'
  }
  const target = await resolveTarget(token, mySlaves(game))
  if (!target) return noTarget(game, '请指定自己的奴隶：/拍卖奴隶 序号 价格（发 /我的奴隶 查看序号），或 /拍卖奴隶 @群友 价格')

  const cfg = game.cfg
  const listed = await game.mutate<{ ok: true; name: string; live: number; price: number; endsAt: number } | { ok: false; text: string }>(
    [target],
    (ps) => {
      const slave = ps.get(target)!
      if (slave.master !== game.userId) return { save: [], result: { ok: false, text: '你不是该奴隶的主人' } }
      const active = activeAuction(slave, game.now)
      if (active) {
        return {
          save: [],
          result: { ok: false, text: `这个奴隶已经在拍卖了（${money(active.price)} 金币，剩 ${hms(active.endsAt - game.now)}），先 /取消拍卖 或等它过期` },
        }
      }
      if (activeOffers(slave, game.now).length) {
        return { save: [], result: { ok: false, text: '这个奴隶还有待处理的求购，先 /购买请求 处理或等它们过期' } }
      }
      if (!Number.isSafeInteger(price) || price <= 0) return { save: [], result: { ok: false, text: '价格必须是正整数金币' } }
      const live = liveValue(slave, cfg)
      const { low, high } = auctionRange(live, cfg)
      if (low > high) return { save: [], result: { ok: false, text: '拍卖价格区间的配置不对（下限高于上限），请找管理员调整' } }
      if (price < low || price > high) {
        return {
          save: [],
          result: {
            ok: false,
            text: `挂价要在 ${low}~${high} 金币之间（实时身价 ${money(live)}，区间 ${pct(cfg.auction_min_ratio)}~${pct(cfg.auction_max_ratio)}）`,
          },
        }
      }
      if (!safeMoney(price)) return { save: [], result: { ok: false, text: '价格太大了，换个小一点的数' } }
      const endsAt = game.now + Math.max(1, cfg.auction_ttl) * 1000
      slave.data.auction = { price, endsAt, seller: game.userId }
      // 报价用到直属人数：读完之后有人改了就从失败里重读，别把过期报价挂上去
      const directCounts = directValueEnabled(cfg) && slave.isCurrent ? [{ id: slave.id, count: slave.directCount }] : []
      return {
        save: [slave],
        checks: directCounts.length ? { directCounts } : undefined,
        result: { ok: true, name: nameOf(slave), live, price, endsAt },
      }
    },
    true,
  )
  if (!listed.ok) return listed.text

  const sellerName = game.session.groupNickname ?? game.session.userName ?? '卖家'
  const share = listed.live > 0 ? `，${pct(listed.price / listed.live)}` : ''
  const ttlMs = Math.max(1, cfg.auction_ttl) * 1000
  const content = [
    `🏷️ 拍卖 · ${sellerName} 的 ${listed.name}`,
    `挂价 ${money(listed.price)} 金币（实时身价 ${money(listed.live)}${share}）`,
    `${hms(ttlMs)}内点「购买」直接成交，过期没人点就作废。`,
    '发不出按键时：发 /拍卖列表 查看编号，再用 /拍卖购买 市场编号',
  ].join('\n')
  const buy = button.callback('购买', auctionData(target, listed.endsAt, game.groupId.slice(-6)), {
    id: TRADE_BUTTON_IDS[0],
    style: 4,
    permission: { type: 2 },
    visitedLabel: '已结束',
    groupId: '1',
  })
  const sent = await game.session.reply({ markdown: { content }, keyboard: keyboard([[buy]]) })
  if (sent.ok) return undefined
  game.ctx.logger.warn('奴隶市场拍卖卡片发送失败，退回文字', {
    error: sent.error,
    code: sent.code,
    traceId: sent.traceId,
  })
  return `${content}\n⚠️ 按键没发出去（机器人可能没有原生 Markdown 权限）：${sent.error ?? '未知错误'}`
}

/** 在售拍卖：按市场编号展示，最多 5 条带「买」按钮；打字路径用 /拍卖购买 市场编号 */
export async function auctionList(game: Game): Promise<GameReply> {
  const all = marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg))
  const listings = all
    .map((player, i) => ({ player, marketNo: i + 1, auction: activeAuction(player, game.now) }))
    .filter(
      (x): x is { player: Player; marketNo: number; auction: Auction } =>
        x.auction !== undefined && x.player.master === x.auction.seller,
    )
  if (!listings.length) return '现在没有在售的拍卖。发 /拍卖奴隶 序号 价格 挂一个吧'

  const sellers = await game.load([...new Set(listings.map((x) => x.auction.seller))])
  const shown = listings.slice(0, MAX_LISTINGS_SHOWN)
  const texted = listings.slice(0, MAX_LISTINGS_TEXT)
  const lines = texted.map(
    (x) =>
      // 行首别用 `4.`：带键盘的消息走 markdown，会被当成有序列表从 1 重新编号
      `[${x.marketNo}] ${nameOf(x.player)} 挂价 ${money(x.auction.price)} 金币（实时身价 ${money(liveValue(x.player, game.cfg))}） 卖家 ${nameOf(sellers.get(x.auction.seller) ?? { id: x.auction.seller, nickname: '' })}（剩 ${hms(x.auction.endsAt - game.now)}）`,
  )
  if (listings.length > texted.length) {
    const rest = listings.slice(texted.length).map((x) => x.marketNo).join('、')
    lines.push(`…还有 ${listings.length - texted.length} 个：${rest}`)
  }
  const content = ['🔨 在售拍卖', ...lines, '点「买」直接成交；没按钮的发 /拍卖购买 编号'].join('\n')

  const rows = shown.map((x, i) => [
    button.callback(`买${x.marketNo}`, auctionData(x.player.id, x.auction.endsAt, game.groupId.slice(-6)), {
      id: TRADE_BUTTON_IDS[i],
      style: 4,
      permission: { type: 2 },
      visitedLabel: '已结束',
      groupId: String(i + 1),
    }),
  ])
  const sent = await game.session.reply({ markdown: { content }, keyboard: keyboard(rows) })
  if (sent.ok) return undefined
  game.ctx.logger.warn('奴隶市场拍卖列表卡片发送失败，退回文字', {
    error: sent.error,
    code: sent.code,
    traceId: sent.traceId,
  })
  return `${content}\n⚠️ 按键没发出去（机器人可能没有原生 Markdown 权限）：${sent.error ?? '未知错误'}`
}

/** 卖家撤拍：清掉拍卖字段，写奴隶那一行 */
export async function cancelAuction(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], mySlaves(game))
  if (!target) return noTarget(game, '请指定要取消拍卖的奴隶：/取消拍卖 序号（发 /我的奴隶 查看序号）或 /取消拍卖 @群友')
  return game.mutate([target], (ps) => {
    const slave = ps.get(target)!
    if (slave.master !== game.userId) return { save: [], result: '你不是该奴隶的主人' }
    if (!slave.data.auction) return { save: [], result: '这个奴隶没有在拍卖' }
    const active = activeAuction(slave, game.now)
    delete slave.data.auction
    return { save: [slave], result: active ? `取消了${nameOf(slave)}的拍卖` : '这个奴隶的拍卖已经过期了，已清理' }
  })
}

interface TradeResult {
  text: string
  code: 0 | 1
}

/**
 * 拍卖成交：价格按挂出时定的，买家另付手续费；原主人拿全价，被买的人额外得十分之一。
 * 按钮和打字路径共用。`expected` 只带过期时刻，价格和卖家从奴隶行上的拍卖状态读，
 * 防止点的是已经换过价的旧卡片
 */
async function settleAuction(game: Game, targetId: string, expected?: AuctionButtonData): Promise<TradeResult> {
  if (targetId === game.session.botId) return { text: '不可以购买我捏~', code: 1 }
  if (targetId === game.userId) return { text: '不可以购买自己捏~', code: 1 }
  return game.mutate<TradeResult>(
    [game.userId, targetId],
    async (ps) => {
      const buyer = ps.get(game.userId)!
      const slave = ps.get(targetId)!
      const cfg = game.cfg
      if (slave.id === buyer.id) return { save: [], result: { text: '不可以购买自己捏~', code: 1 } }
      const auction = activeAuction(slave, game.now)
      if (!auction) return { save: [], result: { text: '这个拍卖已经结束或不存在了，发 /拍卖列表 看看别的', code: 1 } }
      if (expected && auction.endsAt !== expected.endsAt) {
        return { save: [], result: { text: '这个拍卖已经变了，发 /拍卖列表 重新看看', code: 1 } }
      }
      if (slave.master !== auction.seller) return { save: [], result: { text: '这个拍卖已经失效了（卖家已经换人）', code: 1 } }
      if (buyer.id === slave.master) return { save: [], result: { text: '你已经是他的主人了', code: 1 } }
      if (slave.id === buyer.master) return { save: [], result: { text: sample(copywriting.buyMaster), code: 1 } }
      if (await game.isPoorForTrade(buyer)) {
        return { save: [], result: { text: '你的身价在本群垫底（贫困线），不能购买奴隶，先 /打工 把身价提上去', code: 1 } }
      }
      const price = auction.price
      const fee = round2(price * cfg.purchase_tax_rate)
      const total = round2(price + fee)
      if (![price, fee, total].every(safeMoney)) {
        return { save: [], result: { text: '拍卖价格配置不合规，请找管理员调整', code: 1 } }
      }
      if (buyer.currency < total) {
        return { save: [], result: { text: `你买不起！需要${money(total)}金币（含手续费${money(fee)}）`, code: 1 } }
      }
      const cd = purchaseCooldownLeft(game, buyer)
      if (cd > 0) return { save: [], result: { text: purchaseCooldownText(cd), code: 1 } }

      const owner = (await game.load([auction.seller])).get(auction.seller)!
      // 拍卖期间不能挂求购；这里排除买家本人，防止万一有旧冻结时同一行被写两次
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

      const slaveName = nameOf(slave)
      const ownerName = nameOf(owner)
      return {
        save: [buyer, slave, owner, ...refunded],
        checks,
        tax: fee,
        result: {
          text: `成功从${ownerName}的拍卖买下了${slaveName}！花费了${money(price)}金币（手续费${money(fee)}进群奖池），还剩${money(buyerLeft)}金币\n${ownerName}获得了${money(price)}金币，现在拥有${money(owner.currency)}金币\n${slaveName}额外获得了${money(bonus)}金币，现在拥有${money(slave.currency)}金币，${worthText(before, slave.value)}`,
          code: 0,
        },
      }
    },
    true,
  )
}

/** 打字购买：/拍卖购买 市场编号（或 @群友），按钮失效时的退路 */
export async function auctionBuy(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const target = await resolveTarget(tokens[0], async () => marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg)))
  if (!target) return noTarget(game, '请发 /拍卖购买 市场编号（发 /拍卖列表 查看编号），或者 /拍卖购买 @群友')
  return (await settleAuction(game, target)).text
}

/** 拍卖卡片的回调：只许群里点；卖家自己点会被成交时的 master 检查拦住；过期和重复点击也拦在这里 */
export async function auctionButton(input: ButtonInput<Config>): Promise<OutgoingMessage[] | number | string> {
  const { session, ctx, interaction, buttonData } = input
  const parsed = parseAuctionData(buttonData)
  if (!parsed) return 1
  if (session.scene !== 'group' || !session.targetId.endsWith(parsed.groupSuffix)) return 4
  const now = Date.now()
  if (now > parsed.endsAt) {
    await interaction.ack(1)
    return '这个拍卖已经过期了，发 /拍卖列表 看看还有没有别的'
  }
  // 伪造一张很久以后才过期的卡片没有意义，和轮盘一样按当前配置兜底；但别静默失败
  if (parsed.endsAt > now + Math.max(1, ctx.config.auction_ttl) * 1000) {
    await interaction.ack(1)
    return '这张拍卖卡片已经失效了，重新发 /拍卖列表 看看'
  }
  let code: 0 | 1 = 1
  const out = await runGame(session, ctx, async (game) => {
    const result = await settleAuction(game, parsed.target, parsed)
    code = result.code
    return result.text
  })
  await interaction.ack(code)
  return out.length ? out : code
}
