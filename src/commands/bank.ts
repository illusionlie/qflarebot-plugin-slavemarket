import type { Config } from '../config.js'
import { type Game, type GameReply, noTarget } from '../game.js'
import { type Bank, type Player, bankOf, nameOf, pendingInterest, protectOf, round2, touchBank } from '../model.js'
import { type FundPrize, fundAmount } from '../store.js'
import { positiveInt } from '../targets.js'
import { amount } from '../text.js'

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
    if (me.currency < bank.upgradePrice) return { save: [], result: `银行 · 信用升级余额不足\n需要 ${amount(bank.upgradePrice)} 金币 · 余额 ${amount(me.currency)} 金币` }
    upgradeOnce(me, bank, game.cfg)
    me.data.bank = bank
    return {
      save: [me],
      result: [
        '银行 · 信用升级成功',
        `信用 Lv.${bank.level} · 余额 ${amount(me.currency)} 金币`,
        '',
        `计息额度 ${amount(bank.limit)} 金币 · 防盗率 ${percent(protectOf(bank, game.cfg))}`,
        `下次升级费用 ${amount(bank.upgradePrice)} 金币`,
      ].join('\n'),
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
    if (!upgrades) return { save: [], result: `银行 · 一键升级余额不足\n需要 ${amount(bank.upgradePrice)} 金币 · 余额 ${amount(me.currency)} 金币` }
    me.data.bank = bank
    return {
      save: [me],
      result: [
        '银行 · 一键升级成功',
        `升级 ${upgrades} 次 · 信用 Lv.${bank.level}`,
        `总花费 ${amount(spent)} 金币 · 余额 ${amount(me.currency)} 金币`,
        '',
        `计息额度 ${amount(bank.limit)} 金币 · 防盗率 ${percent(protectOf(bank, game.cfg))}`,
        `下次升级费用 ${amount(bank.upgradePrice)} 金币`,
      ].join('\n'),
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
  const me = (await game.load([game.userId])).get(game.userId)!
  const cfg = game.cfg
  const bank = bankOf(me, cfg, game.now)
  const bonus = claimableBonus(me, game.group.board?.prize ?? null)
  return [
    '银行 · 账户概览',
    `余额 ${amount(me.currency)} 金币 · 信用 Lv.${bank.level}`,
    '',
    `可领利息 ${amount(pendingInterest(bank, cfg, game.now))} 金币`,
    `群奖池 ${amount(await fundAmount(game.db, game.groupId))} 金币 · ${bonus > 0 ? `上周待领奖金 ${amount(bonus)} 金币` : '暂无待领奖金'}`,
    ...(bonus > 0 ? ['发送 /领取利息 可一并领取利息和奖金'] : []),
    '',
    `计息额度 ${amount(bank.limit)} 金币（超出部分不计息）`,
    `每小时利率 ${percent(cfg.bank_interest_rate)} · 最多计息 ${cfg.bank_max_interest_hours} 小时`,
    `防盗率 ${percent(protectOf(bank, cfg))} · 升级费用 ${amount(bank.upgradePrice)} 金币`,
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
      return { save: [], result: claimed ? '银行 · 暂无可领取款项\n上周的群奖池奖金已领取' : '银行 · 暂无可领取款项\n利息每小时结算一次' }
    }
    me.currency = round2(me.currency + interest + bonus)
    me.data.bank!.accrued = 0
    // 防重复领只靠这一行自己的版本号：并发两次领取，后一次校验失败重读时会看到标记
    if (bonus > 0) me.data.prizeClaimed = prize!.season
    const lines = ['银行 · 领取成功', `余额 ${amount(me.currency)} 金币`, '']
    if (interest > 0) lines.push(`利息 ${amount(interest)} 金币`)
    if (bonus > 0) lines.push(`上周群奖池奖金 ${amount(bonus)} 金币 · 身价榜第 ${prize!.winners.find((w) => w.id === me.id)!.rank} 名`)
    return { save: [me], result: lines.join('\n') }
  })
}

/** 转账：/转账 金额 @群友。上游先扣自己、再给对方分两次写，这里一条语句写两个人；手续费进群奖池 */
export async function transfer(game: Game, args: string[]): Promise<GameReply> {
  const target = game.mentions[0]?.id
  if (!target) return noTarget(game, '银行 · 转账缺少收款人\n用法：/转账 金额 @群友')
  if (target === game.userId) return '银行 · 无法转账\n不能给自己转账'
  const coins = args.map(positiveInt).find((n) => n !== undefined)
  if (!coins) return '银行 · 转账缺少有效金额\n例如：/转账 500 @群友'
  const cfg = game.cfg
  if (coins < cfg.transfer_min_amount) return `银行 · 转账金额过低\n最低转账金额 ${amount(cfg.transfer_min_amount)} 金币`
  const fee = Math.ceil(coins * cfg.transfer_fee_rate)
  const total = coins + fee
  return game.mutate([game.userId, target], (ps) => {
    const me = ps.get(game.userId)!
    const to = ps.get(target)!
    if (me.currency < total) return { save: [], result: `银行 · 转账余额不足\n需支付 ${amount(total)} 金币（含手续费 ${amount(fee)} 金币）` }
    me.currency = round2(me.currency - total)
    to.currency = round2(to.currency + coins)
    return { save: [me, to], tax: fee, result: `银行 · 转账成功\n${nameOf(to)} 收到 ${amount(coins)} 金币\n\n手续费 ${amount(fee)} 金币进群奖池 · 余额 ${amount(me.currency)} 金币` }
  })
}
