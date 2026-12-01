import type { Config } from '../config.js'
import { type Game, type GameReply, noTarget } from '../game.js'
import { type Bank, type Player, bankOf, liveValue, nameOf, pendingInterest, protectOf, round2, touchBank } from '../model.js'
import { type FundPrize, fundAmount } from '../store.js'
import { positiveInt } from '../targets.js'

const percent = (rate: number) => `${round2(rate * 100)}%`

function upgradeOnce(me: Player, bank: Bank, cfg: Config): number {
  const price = bank.upgradePrice
  me.currency = round2(me.currency - price)
  bank.level += 1
  bank.limit = Math.floor(bank.limit * cfg.bank_limit_increase_multi)
  bank.upgradePrice = Math.max(1, Math.floor(price * cfg.bank_upgrade_price_multi))
  return price
}

export async function upgradeCredit(game: Game): Promise<GameReply> {
  return game.mutate([game.userId], (ps) => {
    const me = ps.get(game.userId)!
    const bank = bankOf(me, game.cfg, game.now)
    if (me.currency < bank.upgradePrice) return { save: [], result: `升级失败！升级需要${bank.upgradePrice}金币\n当前余额：${me.currency}金币` }
    upgradeOnce(me, bank, game.cfg)
    me.data.bank = bank
    return {
      save: [me],
      result: `升级成功！当前信用等级：${bank.level}\n当前计息额度：${bank.limit}金币\n防盗率：${percent(protectOf(bank, game.cfg))}\n下次升级费用：${bank.upgradePrice}金币\n当前余额：${me.currency}金币`,
    }
  })
}

/** 一键升级信用。升级费用倍数被配成 1 时上游会死循环，这里设了上限 */
export async function autoUpgradeCredit(game: Game): Promise<GameReply> {
  return game.mutate([game.userId], (ps) => {
    const me = ps.get(game.userId)!
    const bank = bankOf(me, game.cfg, game.now)
    let spent = 0
    let upgrades = 0
    while (me.currency >= bank.upgradePrice && upgrades < 1000) {
      spent += upgradeOnce(me, bank, game.cfg)
      upgrades++
    }
    if (!upgrades) return { save: [], result: `升级失败！当前升级需要${bank.upgradePrice}金币\n当前余额：${me.currency}金币` }
    me.data.bank = bank
    return {
      save: [me],
      result: `一键升级成功！\n共升级 ${upgrades} 次\n当前信用等级：Lv.${bank.level}\n总花费：${spent}金币\n剩余余额：${me.currency}金币\n下次升级费用：${bank.upgradePrice}金币\n当前计息额度：${bank.limit}金币\n防盗率：${percent(protectOf(bank, game.cfg))}`,
    }
  })
}

/**
 * 上一期群奖池的奖金里，自己现在还能领多少：名单里有自己，且这一期的还没领过。
 * 名单取群行里随榜存的那份（store.ts 的 FundPrize），不另外查奖池表
 */
function claimableBonus(me: Player, prize: FundPrize | null): number {
  if (!prize || me.data.prizeClaimed === prize.season) return 0
  return prize.winners.find((w) => w.id === me.id)?.amount ?? 0
}

export async function bankInfo(game: Game): Promise<GameReply> {
  const me = (await game.loadValued([game.userId])).get(game.userId)!
  const cfg = game.cfg
  const bank = bankOf(me, cfg, game.now)
  const bonus = claimableBonus(me, game.group.board?.prize ?? null)
  return [
    '=====银行信息=====',
    `信用等级：${bank.level}`,
    `当前余额：${me.currency}金币`,
    `基础身价：${me.value}金币`,
    `当前身价：${liveValue(me, cfg)}金币`,
    `计息额度：${bank.limit}金币（超出部分不计息）`,
    `防盗率：${percent(protectOf(bank, cfg))}`,
    `升级费用：${bank.upgradePrice}金币`,
    `可领利息：${pendingInterest(bank, cfg, game.now)}金币`,
    `利率说明：每小时${round2(cfg.bank_interest_rate * 100)}%，最多计算${cfg.bank_max_interest_hours}小时`,
    `群奖池：当前${await fundAmount(game.db, game.groupId)}金币`,
    bonus > 0 ? `你有待领的上周奖金${bonus}金币，发 /领取利息 领取` : '你目前没有待领的群奖池奖金',
  ].join('\n')
}

/** 领取利息（别名 /领取奖金）：利息和上一期的群奖池奖金一起领 */
export async function collectInterest(game: Game): Promise<GameReply> {
  return game.mutate<string>([game.userId], (ps) => {
    const me = ps.get(game.userId)!
    touchBank(me, game.cfg, game.now)
    const interest = me.data.bank!.accrued
    const prize = game.group.board?.prize ?? null
    const bonus = claimableBonus(me, prize)
    if (interest <= 0 && bonus <= 0) {
      // 名单里有自己但已经领过：说清楚，别让人以为奖金没发
      const claimed = prize !== null && me.data.prizeClaimed === prize.season && prize.winners.some((w) => w.id === me.id)
      return { save: [], result: claimed ? '上周的群奖池奖金你已经领过了' : '当前没有可领取的利息，每小时结算一次' }
    }
    me.currency = round2(me.currency + interest + bonus)
    me.data.bank!.accrued = 0
    // 防重复领只靠这一行自己的版本号：并发两次领取，后一次校验失败重读时会看到标记
    if (bonus > 0) me.data.prizeClaimed = prize!.season
    const lines: string[] = []
    if (interest > 0) lines.push(`成功领取利息${interest}金币`)
    if (bonus > 0) lines.push(`领取到上周群奖池奖金${bonus}金币（身价榜第${prize!.winners.find((w) => w.id === me.id)!.rank}名）`)
    lines.push(`当前余额：${me.currency}金币`)
    return { save: [me], result: lines.join('\n') }
  })
}

/** 转账：/转账 金额 @群友。上游先扣自己、再给对方分两次写，这里一条语句写两个人；手续费进群奖池 */
export async function transfer(game: Game, args: string[]): Promise<GameReply> {
  const target = game.mentions[0]?.id
  if (!target) return noTarget(game, '请使用@指定要转账的用户')
  if (target === game.userId) return '不能给自己转账'
  const amount = args.map(positiveInt).find((n) => n !== undefined)
  if (!amount) return '请输入转账金额，例如 /转账 500 @群友'
  const cfg = game.cfg
  if (amount < cfg.transfer_min_amount) return `转账金额不能低于${cfg.transfer_min_amount}金币`
  const fee = Math.ceil(amount * cfg.transfer_fee_rate)
  const total = amount + fee
  return game.mutate([game.userId, target], (ps) => {
    const me = ps.get(game.userId)!
    const to = ps.get(target)!
    if (me.currency < total) return { save: [], result: `余额不足，需要${total}金币（含手续费${fee}）` }
    me.currency = round2(me.currency - total)
    to.currency = round2(to.currency + amount)
    return { save: [me, to], tax: fee, result: `成功转账${amount}金币给${nameOf(to)}\n手续费：${fee}金币（进群奖池）\n剩余余额：${me.currency}金币` }
  })
}
