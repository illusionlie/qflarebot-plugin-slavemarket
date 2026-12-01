import type { Config } from '../config.js'
import type { Game, GameReply } from '../game.js'
import { defaultLiveValue, round2 } from '../model.js'
import { type HelpGroup, helpHtml, renderImage } from '../render.js'
import { everyText } from '../time.js'

const pct = (rate: number) => `${round2(rate * 100)}%`

/**
 * 规则说明：数值随面板配置变化；贫困线关了就不显示该条规则。
 */
function rules(cfg: Config): HelpGroup {
  const freshValue = defaultLiveValue(cfg)
  const valueAdjustment = `浮动额 =（金币余额 − ${cfg.balance_value_threshold}）× ${cfg.balance_value_slope}，最多上浮或下浮 ${cfg.balance_value_cap}；系数或上限为 0 时不浮动`
  const relationshipAdjustment = `有主人时扣 ${cfg.master_value_penalty}（设为 0 不扣）；自己在本群本期每有 1 名直属奴隶加 ${cfg.direct_slave_value_bonus}，合计最多加 ${cfg.direct_slave_value_cap}，不计直属奴隶名下的奴隶。每名加成或总上限为 0 时不加。两项可同时生效，都不受余额变化影响`
  const items: HelpGroup['items'] = [
    { emoji: '💰', command: '金币就是银行余额', desc: '不用存取款，身上的金币直接按下面的银行规则计息' },
    {
      emoji: '📈',
      command: '利息与计息额度',
      desc: `每小时 ${pct(cfg.bank_interest_rate)}，最多连续算 ${cfg.bank_max_interest_hours} 小时。余额里只有「计息额度」以内的部分生息（初始 ${cfg.bank_initial_limit}，升级信用提高），超出部分不计息。发 /领取利息 领取`,
    },
    {
      emoji: '🛡️',
      command: '信用等级 = 防盗率',
      desc: `每级 ${pct(cfg.bank_protect_per_level)}，上限 ${pct(cfg.bank_protect_max)}。被抢时按防盗率少损失。/升级信用 花金币提升`,
    },
    {
      emoji: '📈',
      command: '实时身价',
      desc: `实时身价 = 基础身价 + 余额浮动额 − 有主扣减 + 直属奴隶加成，保留两位小数，最低 ${cfg.min_value}。${valueAdjustment}。${relationshipAdjustment}。初始基础身价 ${cfg.reset_base_value}，余额为 0 且没有主仆关系时的初始实时身价是 ${freshValue}。市场和银行信息显示实时身价，市场仍按基础身价编号。${cfg.poverty_count > 0 ? '贫困线、' : ''}本期身价榜和换期时的群奖池排名都按实时身价算。这些调整不改基础身价，打工收入仍按基础身价算`,
    },
    {
      emoji: '🛒',
      command: '购买自由身',
      desc: `只能直接买没有主人的人：价格 = 对方在本次交易扣款前的实时身价，另付 ${pct(cfg.purchase_tax_rate)} 手续费进群奖池；被买的人基础身价${cfg.purchase_value_change < 0 ? '下降' : '上涨'} ${pct(Math.abs(cfg.purchase_value_change))}。有主的人请走求购或强制购买`,
    },
    {
      emoji: '🏷️',
      command: '拍卖',
      desc: `主人给自己的奴隶挂价，价格在实时身价的 ${pct(cfg.auction_min_ratio)}~${pct(cfg.auction_max_ratio)} 之间；全群可以点按钮按挂价买下，${everyText(cfg.auction_ttl)}内没人点就作废。成交另付 ${pct(cfg.purchase_tax_rate)} 手续费，被买的人基础身价${cfg.purchase_value_change < 0 ? '下降' : '上涨'} ${pct(Math.abs(cfg.purchase_value_change))}。按键需要 Markdown 权限；发不出来就用 /拍卖列表 + /拍卖购买`,
    },
    {
      emoji: '📨',
      command: '请求购买',
      desc: `向主人出价，不低于实时身价的 ${pct(cfg.request_min_ratio)}，不设上限；出价时先冻结价格 + 手续费，主人在 ${everyText(cfg.request_ttl)}内点接受才成交，拒绝或过期自动退回。主人没收到卡片时发 /购买请求`,
    },
    {
      emoji: '💪',
      command: '强制购买',
      desc: `不看主人同不同意，按实时身价的 ${pct(cfg.force_buy_ratio)} 直接买断，另付 ${pct(cfg.purchase_tax_rate)} 手续费；和别的购买共用冷却`,
    },
    {
      emoji: '🕊️',
      command: '放生',
      desc: `放走自己的奴隶，解除主仆关系，并按奴隶当时的实时身价返还 ${pct(cfg.release_refund_rate)} 给主人；贫困线跑路不返还`,
    },
    {
      emoji: '🔓',
      command: '赎身',
      desc: `${1 + cfg.buyback_premium_rate} 倍实时身价买回自己，基础身价 +${pct(cfg.buyback_value_bonus)}；按自己扣款前的实时身价算，主人得该身价的 ${cfg.buyback_master_rate} 倍（不超过赎身总额），余款进群奖池`,
    },
    {
      emoji: '👨‍💻',
      command: '打工涨基础身价',
      desc: `每次打工基础身价 +${pct(cfg.work_value_gain_rate)}（至少 +${cfg.work_value_min_gain}），这是基础身价的主要来源。奴隶打工的收入主人拿 ${pct(cfg.work_owner_share)}、其余归奴隶；一成的概率搞砸，奴隶基础身价 -${cfg.work_fail_value_loss}`,
    },
  ]
  if (cfg.poverty_count > 0) {
    items.push({
      emoji: '⚠️',
      command: '贫困线',
      desc: `在本期玩家中，先排除实时身价恰好等于初始值（${freshValue}）的人，再取实时身价最低的 ${cfg.poverty_count} 位（末位并列都算）。高于初始值也可能入线。命令执行前先处理跑路：主人入线时自己恢复自由，再按更新后的关系判定自己；入线的人不能购买奴隶，名下的奴隶会跑路`,
    })
  }
  items.push(
    // 抢劫和贫困线是两回事，不放进上面那个条件里：贫困线关了，抢主人的规则还在
    {
      emoji: '🦹',
      command: '抢劫',
      desc: `抢到的钱按对方的防盗率打折。可以 @ 自己的主人下手，赃款 ×${cfg.rob_master_loot_multi}。这是拼命的买卖：抢到了自己也掉基础身价（-${pct(cfg.rob_success_value_loss)}）；失败罚钱进群奖池，拿不出钱就掉基础身价（-${pct(cfg.rob_fail_value_loss)}）`,
    },
    {
      emoji: '🎲',
      command: '轮盘',
      desc: `押红、黑（各 18/37）或绿（开出 0，1/37）：押中红 / 黑返 ${cfg.roulette_red_black_payout} 倍、押中绿返 ${cfg.roulette_green_payout} 倍（含本金），没押中注就没了。一注 ${cfg.roulette_min_bet}–${cfg.roulette_max_bet} 金币，冷却 ${everyText(cfg.roulette_cooldown)}${
        cfg.roulette_tax_rate > 0 ? `，赢的钱抽 ${pct(cfg.roulette_tax_rate)} 进群奖池` : ''
      }。不改变基础身价或主仆关系`,
    },
    {
      emoji: '🎁',
      command: '群奖池',
      desc: `购买、拍卖、请求购买、强制购买的手续费、赎身溢价、转账手续费、抢劫失败的罚金、${
        cfg.roulette_tax_rate > 0 ? '轮盘赢钱的抽成、' : ''
      }决斗参赛费里没作为奖励发回的部分都进群奖池。换期时按当时实时身价榜前三 ${pct(cfg.fund_payout_top1)} / ${pct(cfg.fund_payout_top2)} / ${pct(cfg.fund_payout_top3)} 发放，发 /领取利息 领取`,
    },
    {
      emoji: '🔄',
      command: '每周重置',
      desc: '到点后本群第一条命令先结算上期实时身价榜和奖池，再开启新的一期：金币、奴隶关系、基础身价、信用等级全部回到初始值。上期榜单和奖池结算可以回看。关掉每周重置时，奖池只在 /手动奴隶重置 时结算',
    },
  )
  return { title: '规则说明', items }
}

/**
 * 上游 help/index.html 的内容，指令改成框架的写法；备份四件套已去掉，说明按 0.2 的规则写。
 * 这里不写具体数字：数字都在上面的「规则说明」里，跟着面板配置走
 */
const COMMANDS: HelpGroup[] = [
  {
    title: '基础功能',
    items: [
      { emoji: '📊', command: '/奴隶市场', desc: '查看玩家的实时身价和主人；市场编号仍按基础身价排列', example: '/奴隶市场' },
      { emoji: '🛒', command: '/购买奴隶 @群友 或 市场编号', desc: '购买自由身，另付手续费进群奖池；有主的奴隶请用 /请求购买 或 /强制购买', example: '/购买奴隶 @小明 或 /购买奴隶 3' },
      { emoji: '🔍', command: '/我的奴隶', desc: '查看自己的金币、基础身价、实时身价、银行和奴隶信息（带序号）', example: '/我的奴隶' },
      { emoji: '👨‍💻', command: '/打工', desc: '赚金币并涨基础身价；有奴隶派奴隶去，收入和奴隶分成', example: '/打工' },
      { emoji: '🦹', command: '/抢劫 [@群友]', desc: '抢别人的金币，不 @ 就随机挑一个；自己的主人也能抢，赃款打折', example: '/抢劫 或 /抢劫 @小明' },
    ],
  },
  {
    title: '奴隶管理',
    items: [
      { emoji: '💰', command: '/赎身', desc: '按扣款前的实时身价加溢价买回自己，赎身后基础身价上涨，多付的进群奖池', example: '/赎身' },
      { emoji: '🕊️', command: '/放生奴隶 序号 或 @群友', desc: '放生指定的奴隶，解除其主仆关系，并返还一部分实时身价', example: '/放生奴隶 1' },
    ],
  },
  {
    title: '交易与拍卖',
    items: [
      { emoji: '🏷️', command: '/拍卖奴隶 序号 价格', desc: '把自己的奴隶挂上拍卖，价格须在实时身价的区间内；全群可以点按钮按挂价买下', example: '/拍卖奴隶 1 200' },
      { emoji: '🔨', command: '/拍卖列表', desc: '查看在售拍卖（带市场编号）', example: '/拍卖列表' },
      { emoji: '🔨', command: '/拍卖购买 市场编号 或 @群友', desc: '按挂价买下拍卖中的奴隶；按钮发不出来时的打字路径', example: '/拍卖购买 3' },
      { emoji: '↩️', command: '/取消拍卖 我的奴隶序号', desc: '撤下自己的拍卖', example: '/取消拍卖 1' },
      { emoji: '📨', command: '/请求购买 @群友 价格', desc: '向主人出价求购，立即冻结价格 + 手续费；价格不能低于实时身价的区间下限', example: '/请求购买 @小明 200' },
      { emoji: '📥', command: '/购买请求', desc: '查看别人对你名下奴隶的求购，点接受/拒绝按钮处理', example: '/购买请求' },
      { emoji: '✅', command: '/处理请求 接受|拒绝 @买家', desc: '按钮发不出来时，打字处理某位买家的求购', example: '/处理请求 接受 @小明' },
      { emoji: '🛑', command: '/取消请求', desc: '取消自己的求购并退回冻结', example: '/取消请求' },
      { emoji: '💪', command: '/强制购买 @群友 或 市场编号', desc: '按实时身价的倍数（面板可调）直接买断，无需主人同意，共用购买冷却', example: '/强制购买 @小明' },
    ],
  },
  {
    title: '竞技系统',
    items: [
      { emoji: '⚔️', command: '/决斗 我的奴隶序号 对手', desc: '让你的奴隶与其他奴隶决斗，败者基础身价下降，参赛费没发回的部分进群奖池；对手可以 @，也可以是你另一个奴隶的序号', example: '/决斗 1 @小明' },
      { emoji: '🏆', command: '/参加排位赛 序号', desc: '让奴隶参加排位赛，提升段位获得奖励；基础身价越高越容易赢', example: '/参加排位赛 1' },
      { emoji: '📊', command: '/排位赛', desc: '查看自己奴隶的段位和分数', example: '/排位赛' },
    ],
  },
  {
    title: '小游戏',
    items: [
      { emoji: '🎲', command: '/轮盘 [金额] [红|黑|绿]', desc: '押红、黑、绿开轮盘（也可以发 /轮盘赌 或 /roulette）：不带金额发九宫格、只带金额发一排颜色，点一下开转；金额和颜色都带就直接开。按键需要 markdown 权限，发不出时打字', example: '/轮盘 或 /轮盘 500 红' },
    ],
  },
  {
    title: '银行系统',
    items: [
      { emoji: '⭐', command: '/升级信用', desc: '升级银行信用等级，提升计息额度和防盗率', example: '/升级信用 或 /一键升级信用' },
      { emoji: '📊', command: '/银行信息', desc: '查看余额、实时身价、计息额度、防盗率、利息和群奖池', example: '/银行信息' },
      { emoji: '💵', command: '/领取利息', desc: '领取银行利息和上周群奖池的奖金（也可以发 /领取奖金）', example: '/领取利息' },
      { emoji: '💸', command: '/转账 金额 @群友', desc: '向指定用户转账，收取手续费（进群奖池）', example: '/转账 500 @小明' },
    ],
  },
  {
    title: '排行榜',
    items: [
      { emoji: '🏆', command: '/奴隶身价排行榜', desc: '查看本期实时身价榜，按实时身价排名', example: '/奴隶身价排行榜' },
      { emoji: '💰', command: '/奴隶资金排行榜', desc: '查看群内奴隶的金币排行榜', example: '/奴隶资金排行榜' },
      { emoji: '📅', command: '/上周排行榜', desc: '查看上周的金币、身价、奴隶数量、信用等级排行和群奖池结算', example: '/上周排行榜' },
    ],
  },
  {
    title: '训练相关',
    items: [
      { emoji: '🏋️', command: '/训练 序号 或 @群友', desc: '训练指定奴隶，提升其身价', example: '/训练 1' },
      { emoji: '🏋️', command: '/一键训练', desc: '一次性训练所有奴隶，自动计算总费用', example: '/一键训练' },
    ],
  },
  {
    title: '每周重置',
    items: [
      { emoji: '🔄', command: '/奴隶重置状态', desc: '查看每周重置的时间、本群重置记录和群奖池金额', example: '/奴隶重置状态' },
      { emoji: '⚠️', command: '/手动奴隶重置', desc: '清空本群的游戏数据（群主、管理员）', example: '/手动奴隶重置' },
      { emoji: '📖', command: '/奴隶重置帮助', desc: '每周重置的详细说明', example: '/奴隶重置帮助' },
    ],
  },
]

export async function help(game: Game): Promise<GameReply> {
  // 规则放最前面：新人先知道钱是怎么生钱的，再查指令
  const groups = [rules(game.cfg), ...COMMANDS]
  const url = await renderImage(game.ctx, helpHtml(groups))
  if (url) return { image: { url } }
  return [
    '🌟 奴隶市场帮助 🌟',
    ...groups.map((g) =>
      `【${g.title}】\n${g.items.map((it) => (it.example ? `${it.command} - ${it.desc}` : `${it.command}：${it.desc}`)).join('\n')}`,
    ),
    '群里 @机器人 时可以不打 /',
  ].join('\n\n')
}
