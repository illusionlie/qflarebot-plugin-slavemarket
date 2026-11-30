import { type Button, type ButtonInput, type ButtonStyle, type OutgoingMessage, button, keyboard } from '@qqbot/sdk'
import type { Config } from '../config.js'
import { type Game, type GameReply, runGame } from '../game.js'
import { type Player, randInt, round2 } from '../model.js'
import { positiveInt } from '../targets.js'
import { amount } from '../text.js'
import { hms } from '../time.js'

/** 按键数据里的颜色码：红 / 黑 / 绿 */
export type Color = 'r' | 'b' | 'g'

const isColor = (s: string | undefined): s is Color => s === 'r' || s === 'b' || s === 'g'

/**
 * 欧式单零轮盘：0–36 共 37 个号，开出哪个都一样可能。0 是绿，这 18 个号是红，其余 18 个是黑
 */
const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36])
const SLOTS = 37

/** 开出的号是什么颜色 */
export function colorOf(n: number): Color {
  return n === 0 ? 'g' : RED.has(n) ? 'r' : 'b'
}

interface ColorInfo {
  name: string
  emoji: string
  /** 按钮样式：红是白底红字，黑是灰框，绿是蓝框 */
  style: ButtonStyle
  /** 轮盘上有几个这种颜色的号 */
  slots: number
  /** 押中时的返还倍数（含本金） */
  payout: (cfg: Config) => number
}

const COLORS: Record<Color, ColorInfo> = {
  r: { name: '红', emoji: '🔴', style: 3, slots: RED.size, payout: (cfg) => cfg.roulette_red_black_payout },
  b: { name: '黑', emoji: '⚫', style: 0, slots: SLOTS - 1 - RED.size, payout: (cfg) => cfg.roulette_red_black_payout },
  g: { name: '绿', emoji: '🟢', style: 1, slots: 1, payout: (cfg) => cfg.roulette_green_payout },
}
/** 键盘上从左到右的顺序 */
const ORDER: readonly Color[] = ['r', 'b', 'g']
const BET_MULTIPLIERS = [1, 5, 10]

// QQ 要求一张键盘内 ID 唯一，SDK 又按 ID 精确匹配；九格分别注册，但都交给同一个处理器。
const BUTTON_IDS = ['roulette', ...Array.from({ length: ORDER.length * BET_MULTIPLIERS.length - 1 }, (_, i) => `roulette_${i + 2}`)]
/** 一局的有效期：发出去这么久还没点，按键就作废 */
const ROUND_MS = 60 * 1000

// 按 UTF-16 长度保守计算，表情也算在 QQ 的按键 10 字限制里。
const MAX_LABEL = 10
const fit = (head: string, tail: string) => (head.length + tail.length <= MAX_LABEL ? head + tail : head)

/** 九宫格每行的金额：最低下注的 1 / 5 / 10 倍，去掉超过最高下注的。最低下注比最高还高（配错了）时一个不剩 */
export function presetBets(cfg: Config): number[] {
  return [...new Set(BET_MULTIPLIERS.map((k) => k * cfg.roulette_min_bet))].filter((n) => Number.isSafeInteger(n) && n > 0 && n <= cfg.roulette_max_bet)
}

const COLOR_WORDS: Record<string, Color> = { 红: 'r', red: 'r', 黑: 'b', black: 'b', 绿: 'g', green: 'g' }

export interface Bet {
  amount: number
  /** 没给颜色：发一排颜色按键让人点 */
  color?: Color
}

/** 命令参数 → 一注：金额和颜色各最多一个，先后随意。写了别的、同一个给了两遍、只给颜色没给金额，都算不会用 */
export function parseBet(args: string[]): Bet | undefined {
  const bet: { amount?: number; color?: Color } = {}
  for (const a of args) {
    const word = a.toLowerCase()
    const color = Object.hasOwn(COLOR_WORDS, word) ? COLOR_WORDS[word] : undefined
    if (color) {
      if (bet.color) return undefined
      bet.color = color
      continue
    }
    const amount = positiveInt(a)
    if (amount === undefined || bet.amount !== undefined) return undefined
    bet.amount = amount
  }
  return bet.amount === undefined ? undefined : { amount: bet.amount, color: bet.color }
}

export interface Round {
  color: Color
  bet: number
  /** 过期时刻（毫秒），同时是这一局的编号 */
  expireAt: number
  /** 发起人的 openid */
  owner: string
  /** 发出这条菜单的群 openid */
  groupId: string
}

/** 按键数据 `<颜色码>:<金额>:<过期时刻>:<发起人 openid>:<群 openid>` */
export function parseRound(data: string): Round | undefined {
  if (typeof data !== 'string') return undefined
  const [code, betText, expireText, owner, groupId, extra] = data.split(':')
  if (extra !== undefined || !isColor(code) || !owner || !groupId) return undefined
  const bet = positiveInt(betText)
  const expireAt = positiveInt(expireText)
  if (bet === undefined || expireAt === undefined) return undefined
  return { color: code, bet, expireAt, owner, groupId }
}

/** 示例直接用配置的有效金额；命令参数不加千分位。 */
export function rouletteExample(cfg: Config, bet = cfg.roulette_min_bet): string | undefined {
  if (!Number.isSafeInteger(bet) || bet < 1 || bet < cfg.roulette_min_bet || bet > cfg.roulette_max_bet) return undefined
  return `/轮盘 ${bet} 红`
}

function usage(cfg: Config): string {
  const example = rouletteExample(cfg)
  return [
    '🎲 轮盘 · 下注意法',
    '/轮盘：从九宫格选金额和颜色',
    '/轮盘 金额：从按键选颜色',
    '/轮盘 金额 红：直接开（红、黑、绿均可，金额和颜色顺序不限）',
    example ? `按键用不了时，直接发 ${example}` : '当前没有可用下注金额，请联系管理员。',
  ].join('\n')
}

/** 低于下限、高于上限时的提示；合格返回空串 */
function rangeProblem(bet: number, cfg: Config): string {
  const example = rouletteExample(cfg)
  const hint = example ? `换个金额：${example}` : '请联系管理员检查下注限额。'
  if (bet < cfg.roulette_min_bet) return `🎲 轮盘 · 下注太少\n每注至少 ${amount(cfg.roulette_min_bet)} 金币\n${hint}`
  if (bet > cfg.roulette_max_bet) return `🎲 轮盘 · 下注太多\n每注最多 ${amount(cfg.roulette_max_bet)} 金币\n${hint}`
  return ''
}

/** 还要等多久才能再开（毫秒），不用等返回 0 */
function cooldownLeft(game: Game, me: Player): number {
  if (game.ignoreCd) return 0
  return Math.max(0, game.cfg.roulette_cooldown * 1000 - (game.now - (me.data.rouletteAt ?? 0)))
}

type SpinResult = { text: string; code: 0 | 1 | 2 | 3 }

/** 给分留出浮点精度余量，避免大额返还时把相邻的分舍成同一个值。 */
const safeMoney = (n: number) => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / 200

/**
 * 开一局：没押中扣下注，押中把税后盈利加进余额；不碰身价和主仆关系。
 * 按键按过期时刻维护水位，和余额同一次 CAS 写回。客户端置灰只管显示；输赢都推进水位，
 * 并发点击重读时，同一张或更早的菜单都不能再开。打字开局不动水位
 */
async function spin(game: Game, bet: number, color: Color, round?: number): Promise<SpinResult> {
  const cfg = game.cfg
  const range = rangeProblem(bet, cfg)
  if (range) return { text: range, code: 1 }
  const mine = COLORS[color]
  const back = round2(bet * mine.payout(cfg))
  const profit = round2(back - bet)
  const tax = round2(profit * cfg.roulette_tax_rate)
  const net = round2(profit - tax)
  if (back < bet || tax < 0 || tax > profit || ![back, profit, tax, net].every(safeMoney)) {
    return { text: '🎲 轮盘 · 暂时无法下注\n赔率或抽成配置有误，请联系管理员。', code: 1 }
  }
  return game.mutate<SpinResult>([game.userId], (ps) => {
    const me = ps.get(game.userId)!
    if (round !== undefined && round <= (me.data.rouletteRound ?? 0)) {
      return { save: [], result: { text: '🎲 轮盘 · 本局已开过\n再来一局：/轮盘', code: 3 } }
    }
    const left = cooldownLeft(game, me)
    if (left > 0) return { save: [], result: { text: `🎲 轮盘 · 冷却中\n${hms(left)}后可再试`, code: 2 } }
    if (me.currency < bet) {
      const example = rouletteExample(cfg)
      const hint = example && me.currency >= cfg.roulette_min_bet ? `换个金额：${example}` : '可发 /打工 赚金币。'
      return { save: [], result: { text: `🎲 轮盘 · 余额不足\n下注 ${amount(bet)} 金币 · 余额 ${amount(me.currency)}\n${hint}`, code: 1 } }
    }
    const winBalance = round2(me.currency + net)
    if (!safeMoney(me.currency) || !safeMoney(winBalance)) {
      const example = bet > cfg.roulette_min_bet ? rouletteExample(cfg) : undefined
      return { save: [], result: { text: `🎲 轮盘 · 可能超出余额上限\n${example ? `试试更小的金额：${example}` : '请联系管理员检查下注限额。'}`, code: 1 } }
    }

    me.data.rouletteAt = game.now
    if (round !== undefined) me.data.rouletteRound = round

    const n = randInt(0, SLOTS - 1)
    const landed = colorOf(n)
    const opened = COLORS[landed]
    const detail = `开奖：${n}（${opened.name}） · 下注：${amount(bet)}`
    if (landed !== color) {
      me.currency = round2(me.currency - bet)
      return { save: [me], result: { text: `🎲 轮盘 · 没押中\n净亏 ${amount(bet)} 金币 · 余额 ${amount(me.currency)}\n\n${detail}\n你押了${mine.name}色`, code: 0 } }
    }

    me.currency = winBalance
    const win = `🎲 轮盘 · 押中${mine.name}色\n净赚 ${amount(net)} 金币 · 余额 ${amount(me.currency)}\n\n${detail}`
    return {
      save: [me],
      tax,
      result: { text: `${win}${tax > 0 ? `\n群奖池抽成：${amount(tax)} 金币` : ''}`, code: 0 },
      taxFailureResult: { text: `${win}\n群奖池抽成：${amount(tax)} 金币（已扣除，奖池入账失败）`, code: 0 },
    }
  })
}

/** 键盘上方的赔率：红、黑是同一个倍数，合着说 */
function oddsLines(cfg: Config): string[] {
  const { r, b, g } = COLORS
  return [
    `${r.emoji} 红 / ${b.emoji} 黑：${r.slots}/${SLOTS}，押中返 ×${r.payout(cfg)}`,
    `${g.emoji} 绿：${g.slots}/${SLOTS}，押中返 ×${g.payout(cfg)}`,
  ]
}

function colorButton(game: Game, color: Color, bet: number, expireAt: number, amountText: string, id: string): Button {
  const info = COLORS[color]
  const tail = ` ${amountText}`
  return button.callback(fit(`${info.emoji}${info.name}`, tail), `${color}:${bet}:${expireAt}:${game.userId}:${game.groupId}`, {
    id,
    style: info.style,
    groupId: String(expireAt),
    visitedLabel: fit(`已押${info.name}`, tail),
    // 客户端先限制点击，回调还要核对发起人和群，不能靠按键置灰防重放
    permission: { type: 0, specify_user_ids: [game.userId] },
  })
}

/**
 * 发一局带键盘的消息：`bets` 每个金额一行，一行红黑绿三个按钮。发菜单不写下注数据，点了才结算。
 * 机器人没有 markdown 权限时带按键的消息发不出去，退回文字让人打字
 */
async function sendKeyboard(game: Game, bets: number[], lines: string[]): Promise<GameReply> {
  const expireAt = game.now + ROUND_MS
  // 不缩写大额下注，避免看着同一个金额，实际扣的钱却不同。
  const useTiers = bets.some((bet) => `🔴红 ${bet}`.length > MAX_LABEL)
  const rows = bets.map((bet, i) =>
    ORDER.map((color, j) => colorButton(game, color, bet, expireAt, useTiers ? `${i + 1}档` : String(bet), BUTTON_IDS[i * ORDER.length + j]!)),
  )
  const tiers = useTiers ? bets.map((bet, i) => `第${i + 1}档：${bet} 金币`) : []
  const sent = await game.session.reply({ markdown: { content: [...lines, ...tiers].join('\n') }, keyboard: keyboard(rows) })
  if (sent.ok) return undefined
  const example = rouletteExample(game.cfg, bets[0])
  return `🎲 轮盘 · 按键未发出\n${example ? `直接下注：${example}（也可押黑或绿）` : '请联系管理员检查下注限额。'}`
}

/**
 * 轮盘。三种用法：
 * - /轮盘：九宫格，每行一个预设金额，点一格开转
 * - /轮盘 金额：一排三个颜色，点一个开转
 * - /轮盘 金额 红：直接开——机器人发不出按键时的退路
 */
export async function roulette(game: Game, args: string[]): Promise<GameReply> {
  if (!args.length) {
    const bets = presetBets(game.cfg)
    if (!bets.length) return `🎲 轮盘 · 暂无可选下注\n最低 ${amount(game.cfg.roulette_min_bet)} 金币 · 最高 ${amount(game.cfg.roulette_max_bet)} 金币\n请联系管理员检查下注限额。`
    return sendKeyboard(game, bets, [
      `🎲 轮盘 · 点一格开转（${ROUND_MS / 1000} 秒内）`,
      ...oddsLines(game.cfg),
      '要下别的数（或发不出按键时）：/轮盘 金额 红',
    ])
  }
  const bet = parseBet(args)
  if (!bet) return usage(game.cfg)
  // 金额给了颜色没给：发一排颜色。下注先过一遍上下限，别让人点下去才发现押不了
  if (!bet.color) {
    const range = rangeProblem(bet.amount, game.cfg)
    if (range) return range
    return sendKeyboard(game, [bet.amount], [`🎲 轮盘 · 下注 ${bet.amount} 金币`, `${ROUND_MS / 1000} 秒内点一个颜色开转`, ...oddsLines(game.cfg)])
  }
  return (await spin(game, bet.amount, bet.color)).text
}

/**
 * 轮盘的按键。回调事件不带群角色，鉴权只能在处理器里做：按钮只许发起人点，数据里再核一遍发起人（照 reset.ts）。
 * 走 runGame 这个外壳，换期、贫困线的连带效果、出错的提示都和命令一致
 */
export async function rouletteButton(input: ButtonInput<Config>): Promise<OutgoingMessage[] | number | string> {
  const { session, ctx, interaction, buttonData } = input
  const round = parseRound(buttonData)
  if (!round) return 1
  if (session.scene !== 'group' || session.userId !== round.owner || session.targetId !== round.groupId) return 4
  const now = Date.now()
  if (round.expireAt > now + ROUND_MS) return 1
  if (now > round.expireAt) {
    await interaction.ack(1)
    return `🎲 轮盘 · 本局已过期\n按键限 ${ROUND_MS / 1000} 秒内使用。重新开局：/轮盘`
  }
  let code: SpinResult['code'] = 1
  const out = await runGame(session, ctx, async (game) => {
    const result = await spin(game, round.bet, round.color, round.expireAt)
    code = result.code
    return result.text
  })
  // 业务失败也回文字，但不能让框架自动用成功码确认这次点击。
  await interaction.ack(code)
  return out.length ? out : code
}

export const buttons = Object.fromEntries(BUTTON_IDS.map((id) => [id, rouletteButton]))
