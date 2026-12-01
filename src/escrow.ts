import type { Game } from './game.js'
import { type Player, activeOffers, round2 } from './model.js'

/**
 * 把某个奴隶名下还在有效期内的求购冻结退回买家。返回被改动、需要写回的买家。
 * 只退 escrow 与 offer 对得上的那些：过期、已处理、买家已离开的都跳过。
 * `except` 里的买家不动（接受求购时，成交的那一笔不该退）。
 * 退钱和后面的所有权变更由调用方放进同一次 savePlayers，不单独写。
 */
export async function refundOffers(game: Game, slave: Player, except?: ReadonlySet<string>): Promise<Player[]> {
  const offers = activeOffers(slave, game.now).filter((o) => !except?.has(o.buyer))
  if (!offers.length) return []
  const buyers = await game.load(offers.map((o) => o.buyer))
  const refunded: Player[] = []
  for (const offer of offers) {
    const buyer = buyers.get(offer.buyer)
    if (!buyer) continue
    const escrow = buyer.data.escrow
    if (!escrow || escrow.target !== slave.id || escrow.endsAt !== offer.endsAt || escrow.amount !== offer.amount) continue
    buyer.currency = round2(buyer.currency + escrow.amount)
    delete buyer.data.escrow
    refunded.push(buyer)
  }
  return refunded
}
