import { type ButtonInput, type OutgoingMessage, button, keyboard, qqAt } from '@qqbot/sdk'
import copywriting from '../copywriting.json'
import type { Config } from '../config.js'
import { refundOffers } from '../escrow.js'
import { type Game, type GameReply, noTarget, runGame } from '../game.js'
import {
  type Offer,
  type Player,
  activeAuction,
  activeOffers,
  clampValue,
  clearTradeState,
  directValueEnabled,
  escrowAmount,
  liveValue,
  nameOf,
  round2,
  safeMoney,
  sample,
} from '../model.js'
import { loadGroupPlayers, loadSlaves } from '../store.js'
import { hms } from '../time.js'
import { type TargetToken, mentionedUsers } from '../targets.js'
import { TRADE_BUTTON_IDS } from './tradeIds.js'
import {
  marketOrder,
  money,
  purchaseCooldownLeft,
  purchaseCooldownText,
  resolveTarget,
  targetAndPrice,
} from './trade.js'

const pct = (rate: number) => `${round2(rate * 100)}%`
/** 一个奴隶最多同时挂几条求购；卡片也最多展示这么多条 */
const MAX_OFFERS = 5

/**
 * 按钮数据 `req:<a|r>:<奴隶 openid>:<求购序号>:<过期时刻>:<群 openid 后 6 位>`。
 * QQ 的按钮 data 长度有限，买家/主人/价格都从奴隶行上的求购状态读，别塞进载荷
 */
function requestData(action: 'a' | 'r', targetId: string, index: number, endsAt: number, groupSuffix: string): string {
  return `req:${action}:${targetId}:${index}:${endsAt}:${groupSuffix}`
}

interface RequestButtonData {
  action: 'a' | 'r'
  target: string
  index: number
  endsAt: number
  groupSuffix: string
}

function parseRequestData(data: string): RequestButtonData | undefined {
  if (typeof data !== 'string') return undefined
  const [kind, action, target, indexText, endsText, groupSuffix, extra] = data.split(':')
  if (kind !== 'req' || extra !== undefined || (action !== 'a' && action !== 'r') || !target || !groupSuffix) {
    return undefined
  }
  const index = Number(indexText)
  const endsAt = Number(endsText)
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(endsAt) || endsAt <= 0) return undefined
  return { action, target, index, endsAt, groupSuffix }
}

function removeOffer(slave: Player, buyerId: string): void {
  if (!slave.data.offers) return
  slave.data.offers = slave.data.offers.filter((o) => o.buyer !== buyerId)
  if (!slave.data.offers.length) delete slave.data.offers
}

function worthText(before: number, after: number): string {
  return after < before
    ? `基础身价下降${money(before)}->${money(after)}`
    : after > before
      ? `基础身价上涨${money(before)}->${money(after)}`
      : `基础身价不变，仍是${money(after)}`
}

type RequestOutcome =
  | { ok: false; text: string }
  | {
      ok: true
      owner: string
      slaveName: string
      buyerName: string
      live: number
      price: number
      fee: number
      amount: number
      endsAt: number
      /** 新报价在有效求购列表里的位置，按钮数据只带这个序号 */
      index: number
    }

/**
 * 请求购买：买家出价（不低于实时身价的区间下限，不设上限），立即冻结价格 + 手续费，
 * 写入奴隶的求购列表。主人会收到一条带 @ 的主动消息；发不出去就回退到 /购买请求
 */
export async function requestPurchase(game: Game, tokens: TargetToken[]): Promise<GameReply> {
  const { target: token, price } = targetAndPrice(tokens)
  if (!token || price === undefined) {
    return '用法：/请求购买 @群友 价格（价格不低于实时身价的区间下限，不设上限），或 /请求购买 市场编号 价格'
  }
  const target = await resolveTarget(token, async () => marketOrder(await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg)))
  if (!target) return noTarget(game, '请 @ 要购买的群友，或者发 /请求购买 市场编号 价格（发 /奴隶市场 查看编号）')
  if (target === game.session.botId) return '不可以购买我捏~'
  if (target === game.userId) return '不可以购买自己捏~'

  const cfg = game.cfg
  const outcome = await game.mutate<RequestOutcome>(
    [game.userId, target],
    async (ps) => {
      const buyer = ps.get(game.userId)!
      const slave = ps.get(target)!
      if (slave.id === buyer.id) return { save: [], result: { ok: false, text: '不可以购买自己捏~' } }
      const live = liveValue(slave, cfg)
      const min = Math.ceil(round2(live * cfg.request_min_ratio))
      if (!Number.isSafeInteger(price) || price <= 0) {
        return { save: [], result: { ok: false, text: '出价必须是正整数金币' } }
      }
      if (slave.master === buyer.id) return { save: [], result: { ok: false, text: '你已经是他的主人了' } }
      if (slave.id === buyer.master) return { save: [], result: { ok: false, text: sample(copywriting.buyMaster) } }
      if (!slave.master) return { save: [], result: { ok: false, text: '对方是自由身，直接 /购买奴隶 就行，不用求购' } }
      if (price < min) {
        return {
          save: [],
          result: { ok: false, text: `出价太低了：至少 ${min} 金币（实时身价 ${money(live)} 的 ${pct(cfg.request_min_ratio)}）` },
        }
      }
      if (activeAuction(slave, game.now)) {
        return { save: [], result: { ok: false, text: '这个奴隶正在拍卖，去 /拍卖列表 看看有没有人拍下' } }
      }
      if (await game.isPoorForTrade(buyer)) {
        return { save: [], result: { ok: false, text: '你的身价在本群垫底（贫困线），不能购买奴隶，先 /打工 把身价提上去' } }
      }

      const current = buyer.data.escrow
      if (current && current.endsAt > game.now) {
        return {
          save: [],
          result: { ok: false, text: `你还有一笔冻结中的购买请求（剩 ${hms(current.endsAt - game.now)}），先 /取消请求 或等它过期` },
        }
      }
      // 到期的冻结理论上在外壳里已经退过；这里再兜一次，避免它挡住下一笔
      if (current) {
        buyer.currency = round2(buyer.currency + current.amount)
        delete buyer.data.escrow
      }
      const cd = purchaseCooldownLeft(game, buyer)
      if (cd > 0) return { save: [], result: { ok: false, text: purchaseCooldownText(cd) } }

      const offers = activeOffers(slave, game.now)
      if (offers.length >= MAX_OFFERS) {
        return { save: [], result: { ok: false, text: `这个奴隶的待处理求购已经有 ${MAX_OFFERS} 条了，等一会儿再试` } }
      }
      const amount = escrowAmount(price, cfg)
      const fee = round2(amount - price)
      if (![price, amount, fee].every(safeMoney)) {
        return { save: [], result: { ok: false, text: '出价太大了，换个小一点的数' } }
      }
      if (buyer.currency < amount) {
        return { save: [], result: { ok: false, text: `你买不起！需要冻结 ${money(amount)} 金币（含手续费 ${money(fee)}）` } }
      }

      const endsAt = game.now + Math.max(1, cfg.request_ttl) * 1000
      buyer.currency = round2(buyer.currency - amount)
      buyer.data.escrow = { target: slave.id, amount, endsAt }
      buyer.data.purchaseAt = game.now
      slave.data.offers = [...offers, { buyer: buyer.id, price, amount, endsAt }]

      const directCounts: { id: string; count: number }[] = []
      if (directValueEnabled(cfg)) {
        if (slave.isCurrent) directCounts.push({ id: slave.id, count: slave.directCount })
        if (buyer.isCurrent && cfg.poverty_count > 0) directCounts.push({ id: buyer.id, count: buyer.directCount })
      }
      return {
        save: [buyer, slave],
        checks: directCounts.length ? { directCounts } : undefined,
        result: {
          ok: true,
          owner: slave.master,
          slaveName: nameOf(slave),
          buyerName: nameOf(buyer),
          live,
          price,
          fee,
          amount,
          endsAt,
          index: offers.length,
        },
      }
    },
    true,
  )
  if (!outcome.ok) return outcome.text

  const owner = (await game.load([outcome.owner])).get(outcome.owner)!
  const ownerName = nameOf(owner)
  const ttl = hms(outcome.endsAt - game.now)
  const ownerOnly = { type: 0 as const, specify_user_ids: [outcome.owner] }
  const groupSuffix = game.groupId.slice(-6)
  const accept = button.callback('接受', requestData('a', target, outcome.index, outcome.endsAt, groupSuffix), {
    id: TRADE_BUTTON_IDS[0],
    style: 1,
    permission: ownerOnly,
    visitedLabel: '已接受',
    groupId: '1',
  })
  const reject = button.callback('拒绝', requestData('r', target, outcome.index, outcome.endsAt, groupSuffix), {
    id: TRADE_BUTTON_IDS[1],
    style: 0,
    permission: ownerOnly,
    visitedLabel: '已拒绝',
    groupId: '1',
  })
  const notice = [
    `${qqAt(outcome.owner)} 有人想买你的奴隶 ${outcome.slaveName}`,
    `${outcome.buyerName} 出价 ${money(outcome.price)} 金币（实时身价 ${money(outcome.live)}），已冻结 ${money(outcome.amount)}（含手续费 ${money(outcome.fee)}）`,
    `${ttl}内点「接受」成交，点「拒绝」退款；过期自动退回。`,
    '也可以发 /购买请求 查看。',
  ].join('\n')

  let notified = false
  let failure = ''
  try {
    const sent = await game.ctx.api.sendMessage(
      { scene: 'group', id: game.groupId },
      { markdown: { content: notice }, keyboard: keyboard([[accept, reject]]) },
    )
    notified = sent.ok
    if (!sent.ok) {
      failure = sent.error ?? '未知错误'
      game.ctx.logger.info('奴隶市场求购主动消息发送失败，回退到 /购买请求', {
        error: sent.error,
        code: sent.code,
        traceId: sent.traceId,
      })
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err)
    game.ctx.logger.info('奴隶市场求购主动消息发送失败，回退到 /购买请求', { error: failure })
  }

  return [
    `已向${ownerName}发出求购：以 ${money(outcome.price)} 金币买 ${outcome.slaveName}`,
    `已冻结 ${money(outcome.amount)} 金币（含手续费 ${money(outcome.fee)}），${ttl}内没成交会自动退回`,
    notified ? '已经给主人发了带 @ 的处理卡片。' : `没能主动通知主人（${failure}）。让 TA 发 /购买请求 查看。`,
    '反悔可以发 /取消请求。',
  ].join('\n')
}

interface RequestSettlement {
  text: string
  code: 0 | 1
}

/**
 * 接受 / 拒绝一笔求购。按钮和 /处理请求 共用。
 * 接受时价格给主人、手续费进奖池，其他买家的冻结一起退回；拒绝只退当前买家
 */
async function settleRequest(
  game: Game,
  action: 'a' | 'r',
  targetId: string,
  buyerId: string,
  expectedEndsAt?: number,
): Promise<RequestSettlement> {
  return game.mutate<RequestSettlement>([game.userId, targetId, buyerId], async (ps) => {
    const owner = ps.get(game.userId)!
    const slave = ps.get(targetId)!
    const buyer = ps.get(buyerId)!
    const cfg = game.cfg
    if (buyer.id === slave.id || buyer.id === owner.id) {
      return { save: [], result: { text: '不能买自己名下的奴隶', code: 1 } }
    }
    if (slave.master !== owner.id) return { save: [], result: { text: '这个奴隶已经不在你名下了', code: 1 } }
    const offer: Offer | undefined = activeOffers(slave, game.now).find((o) => o.buyer === buyerId)
    if (!offer) return { save: [], result: { text: '这个请求已经过期或被处理了', code: 1 } }
    if (expectedEndsAt !== undefined && offer.endsAt !== expectedEndsAt) {
      return { save: [], result: { text: '这个请求已经变了，请重新发 /购买请求', code: 1 } }
    }
    const escrow = buyer.data.escrow
    const matches = !!escrow && escrow.target === slave.id && escrow.endsAt === offer.endsAt && escrow.amount === offer.amount

    if (action === 'r') {
      const save: Player[] = []
      if (matches && escrow) {
        buyer.currency = round2(buyer.currency + escrow.amount)
        delete buyer.data.escrow
        save.push(buyer)
      }
      removeOffer(slave, buyerId)
      save.push(slave)
      return {
        save,
        result: {
          text: matches && escrow ? `已拒绝${nameOf(buyer)}的求购，退回 ${money(escrow.amount)} 金币` : `已拒绝${nameOf(buyer)}的求购（冻结已经失效）`,
          code: 0,
        },
      }
    }

    if (!matches || !escrow) {
      // 买家取消或冻结过期了：把这条失效报价清掉，不能成交
      removeOffer(slave, buyerId)
      return { save: [slave], result: { text: '这笔求购已经失效（买家取消或冻结过期），已从列表里移除', code: 1 } }
    }

    const price = offer.price
    const fee = round2(offer.amount - price)
    if (!(fee >= 0) || ![price, fee, offer.amount].every(safeMoney)) {
      return { save: [], result: { text: '这笔求购的金额不合规，请让买家取消后重新出价', code: 1 } }
    }
    // 出价那会儿不贫困不代表现在不贫困：冻结的 5 分钟里可能被买成奴隶，重新核一次
    if (await game.isPoorForTrade(buyer)) {
      return {
        save: [],
        result: { text: '买家现在在贫困线，不能购买奴隶，这笔求购不能成交；可以让买家 /取消请求 或点拒绝退回', code: 1 },
      }
    }
    const directCounts = directValueEnabled(cfg) && buyer.isCurrent ? [{ id: buyer.id, count: buyer.directCount }] : []
    const checks = directCounts.length ? { directCounts } : undefined

    const refunded = await refundOffers(game, slave, new Set([buyerId]))
    const before = slave.value
    owner.currency = round2(owner.currency + price)
    delete buyer.data.escrow
    slave.value = clampValue(slave.value * (1 + cfg.purchase_value_change), cfg)
    slave.data.boughtAt = game.now
    const bonus = round2(price / 10)
    slave.currency = round2(slave.currency + bonus)
    slave.master = buyer.id
    clearTradeState(slave)

    const slaveName = nameOf(slave)
    const buyerName = nameOf(buyer)
    const done = `已接受${buyerName}的求购：${slaveName}以 ${money(price)} 金币成交（手续费 ${money(fee)} 进群奖池）\n你获得了 ${money(price)} 金币，现在拥有 ${money(owner.currency)} 金币\n${buyerName} 的冻结已扣除，还剩 ${money(buyer.currency)} 金币；${slaveName}额外获得 ${money(bonus)} 金币，${worthText(before, slave.value)}`
    return {
      save: [owner, slave, buyer, ...refunded],
      checks,
      tax: fee,
      result: { text: done, code: 0 },
      taxFailureResult: { text: `${done}（手续费 ${money(fee)} 进奖池失败）`, code: 0 },
    }
  }, true)
}

/** 主人查看待处理的求购：文字 + 接受/拒绝按钮；超过 5 条的部分让 /处理请求 处理 */
export async function pendingRequests(game: Game): Promise<GameReply> {
  const slaves = await loadSlaves(game.db, game.groupId, game.userId, game.group.season, game.cfg)
  const rows = slaves
    .flatMap((slave) => activeOffers(slave, game.now).map((offer, index) => ({ slave, offer, index })))
    .sort((a, b) => a.offer.endsAt - b.offer.endsAt || a.slave.id.localeCompare(b.slave.id))
  if (!rows.length) return '现在没有待处理的购买请求'

  const buyers = await game.load([...new Set(rows.map((r) => r.offer.buyer))])
  const shown = rows.slice(0, MAX_OFFERS)
  const lines = shown.map((r, i) => {
    const buyerName = nameOf(buyers.get(r.offer.buyer) ?? { id: r.offer.buyer, nickname: '' })
    return `${i + 1}. ${buyerName} 出价 ${money(r.offer.price)} 金币买 ${nameOf(r.slave)}（剩 ${hms(r.offer.endsAt - game.now)}）`
  })
  if (rows.length > shown.length) lines.push(`…还有 ${rows.length - shown.length} 条，用 /处理请求 接受|拒绝 @买家`)
  const content = [
    '📨 待处理的购买请求',
    ...lines,
    '点「接受」成交，点「拒绝」退款。',
    '发不出按键时：/处理请求 接受|拒绝 @买家',
  ].join('\n')

  const ownerOnly = { type: 0 as const, specify_user_ids: [game.userId] }
  const groupSuffix = game.groupId.slice(-6)
  const keyboardRows = shown.map((r, i) => [
    button.callback('接受', requestData('a', r.slave.id, r.index, r.offer.endsAt, groupSuffix), {
      id: TRADE_BUTTON_IDS[i * 2],
      style: 1,
      permission: ownerOnly,
      visitedLabel: '已接受',
      groupId: String(i + 1),
    }),
    button.callback('拒绝', requestData('r', r.slave.id, r.index, r.offer.endsAt, groupSuffix), {
      id: TRADE_BUTTON_IDS[i * 2 + 1],
      style: 0,
      permission: ownerOnly,
      visitedLabel: '已拒绝',
      groupId: String(i + 1),
    }),
  ])
  const sent = await game.session.reply({ markdown: { content }, keyboard: keyboard(keyboardRows) })
  if (sent.ok) return undefined
  game.ctx.logger.warn('奴隶市场求购列表卡片发送失败，退回文字', {
    error: sent.error,
    code: sent.code,
    traceId: sent.traceId,
  })
  return `${content}\n⚠️ 按键没发出去（机器人可能没有原生 Markdown 权限）：${sent.error ?? '未知错误'}`
}

/** 打字处理：/处理请求 接受|拒绝 @买家；只有一个待处理时可以不 @ */
export async function handleRequest(game: Game, args: string[]): Promise<GameReply> {
  const word = args.find((a) => a === '接受' || a === '拒绝')
  const action = word === '接受' ? 'a' : word === '拒绝' ? 'r' : undefined
  if (!action) return '用法：/处理请求 接受|拒绝 @买家（也可以点 /购买请求 里的按钮）'
  const mentions = mentionedUsers(game.session)
  const buyerId = mentions[0]?.id

  const slaves = await loadSlaves(game.db, game.groupId, game.userId, game.group.season, game.cfg)
  const candidates = slaves.flatMap((slave) => activeOffers(slave, game.now).map((offer) => ({ slave, offer })))
  if (!candidates.length) return '现在没有待处理的购买请求'
  const match = buyerId
    ? candidates.find((c) => c.offer.buyer === buyerId)
    : candidates.length === 1
      ? candidates[0]
      : undefined
  if (!match) {
    if (buyerId) return '没有找到这个买家对你的待处理求购'
    return `有 ${candidates.length} 条待处理求购，请 @ 买家 指定：/处理请求 ${word} @买家`
  }
  return (await settleRequest(game, action, match.slave.id, match.offer.buyer, match.offer.endsAt)).text
}

/** 买家取消自己的冻结：退钱，并把求购从奴隶列表里去掉 */
export async function cancelRequest(game: Game): Promise<GameReply> {
  const me = (await game.load([game.userId])).get(game.userId)!
  if (!me.data.escrow) return '你没有冻结中的购买请求'
  return game.mutate([game.userId], async (ps) => {
    const buyer = ps.get(game.userId)!
    const escrow = buyer.data.escrow
    if (!escrow) return { save: [], result: '这笔请求已经处理过了' }
    buyer.currency = round2(buyer.currency + escrow.amount)
    delete buyer.data.escrow
    const save: Player[] = [buyer]
    const target = (await game.load([escrow.target])).get(escrow.target)!
    if (target.isCurrent && target.data.offers) {
      removeOffer(target, buyer.id)
      save.push(target)
    }
    return { save, result: `已取消求购，退回 ${money(escrow.amount)} 金币` }
  })
}

/** 求购卡片的回调：只许主人在原群点，过期和重复点击都拦在这里 */
export async function requestButton(input: ButtonInput<Config>): Promise<OutgoingMessage[] | number | string> {
  const { session, ctx, interaction, buttonData } = input
  const parsed = parseRequestData(buttonData)
  if (!parsed) return 1
  if (session.scene !== 'group' || !session.targetId.endsWith(parsed.groupSuffix)) return 4
  const now = Date.now()
  if (now > parsed.endsAt) {
    await interaction.ack(1)
    return '这条求购已经过期了，买家的冻结会自动退回'
  }
  if (parsed.endsAt > now + Math.max(1, ctx.config.request_ttl) * 1000) {
    await interaction.ack(1)
    return '这张求购卡片已经失效了，发 /购买请求 重新查看'
  }
  let code: 0 | 1 = 1
  const out = await runGame(session, ctx, async (game) => {
    const slave = (await game.load([parsed.target])).get(parsed.target)!
    if (slave.master !== game.userId) return '这条求购只能由主人处理'
    const offer = activeOffers(slave, game.now)[parsed.index]
    if (!offer || offer.endsAt !== parsed.endsAt) return '这个请求已经过期或被处理了，发 /购买请求 重新查看'
    const result = await settleRequest(game, parsed.action, parsed.target, offer.buyer, parsed.endsAt)
    code = result.code
    return result.text
  })
  await interaction.ack(code)
  return out.length ? out : code
}
