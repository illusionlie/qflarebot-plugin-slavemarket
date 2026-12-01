/**
 * 面板配置。上游是嵌套的 YAML（buyBack.cooldown 之类），面板遇到嵌套对象会退化成 JSON 文本框，
 * 所以摊平成一层；时间仍按秒填。冷却、训练、排位奖励这些没动的数值和默认值与上游一致，
 * 经济这一块（银行、打工、购买、赎身、抢劫、奖池、贫困线）按 0.2 的规则重定过
 */
export interface Config {
  buyback_cooldown: number
  buyback_max_times: number
  /** 赎身价 = 身价 × (1 + 溢价) */
  buyback_premium_rate: number
  /** 赎身时主人实得 = 身价 × 这个倍数；赎身价里多出来的部分进群奖池 */
  buyback_master_rate: number
  buyback_value_bonus: number

  rob_cooldown: number
  rob_success_rate: number
  /** 失败罚金 = min(余额 × 这个比例, rob_max_penalty)，进群奖池 */
  rob_penalty: number
  /** 赃款 = min(对方余额 × 这个比例 × (1 − 防盗率), rob_max_loot) */
  rob_loot_rate: number
  rob_max_loot: number
  rob_max_penalty: number
  /** 抢的是自己主人时赃款再乘这个 */
  rob_master_loot_multi: number
  /** 抢到了自己的身价也掉：− floor(身价 × 这个比例) */
  rob_success_value_loss: number
  /** 抢劫失败又拿不出罚款（罚不出 1 金币）时，改扣身价：− floor(身价 × 这个比例) */
  rob_fail_value_loss: number

  work_cooldown: number
  work_slaveowner_cooldown: number
  work_base_min: number
  work_base_max: number
  work_slave_base_min: number
  work_slave_base_max: number
  /** 按身价的那部分收入 = randInt(身价 ÷ divisor_max, 身价 ÷ divisor_min) */
  work_value_divisor_min: number
  work_value_divisor_max: number
  /** 每打一次工身价 + max(work_value_min_gain, floor(身价 × 这个比例)) */
  work_value_gain_rate: number
  work_value_min_gain: number
  /** 奴隶打工的收入里主人拿的比例，其余归奴隶 */
  work_owner_share: number
  /** 奴隶打工搞砸时固定掉这么多身价（下限 min_value） */
  work_fail_value_loss: number

  purchase_cooldown: number
  /** 买方另付的手续费 = 身价 × 这个比例，进群奖池 */
  purchase_tax_rate: number
  /** 被买者身价 × (1 + 这个比例)，负数是下降 */
  purchase_value_change: number

  /** 拍卖挂价下限：价格 ≥ 实时身价 × 这个比例 */
  auction_min_ratio: number
  /** 拍卖挂价上限：价格 ≤ 实时身价 × 这个比例 */
  auction_max_ratio: number
  /** 拍卖卡片有效期（秒），到期没人点就作废 */
  auction_ttl: number
  /** 请求购买出价下限：价格 ≥ 实时身价 × 这个比例，不设上限 */
  request_min_ratio: number
  /** 求购冻结有效期（秒），到期自动退款 */
  request_ttl: number
  /** 强制购买价格 = 实时身价 × 这个倍数 */
  force_buy_ratio: number
  /** 放生返还 = 奴隶实时身价 × 这个比例，给主人 */
  release_refund_rate: number

  /** 计息额度：余额里最多这么多钱生息，超出部分不计息（不限制持有） */
  bank_initial_limit: number
  bank_initial_level: number
  bank_upgrade_price_multi: number
  bank_limit_increase_multi: number
  bank_initial_upgrade_price: number
  bank_interest_rate: number
  bank_max_interest_hours: number
  /** 防盗率 = min(bank_protect_max, 信用等级 × bank_protect_per_level) */
  bank_protect_per_level: number
  bank_protect_max: number

  training_cooldown: number
  training_success_rate: number
  training_cost_rate: number
  training_value_increase_rate: number

  arena_cooldown: number
  arena_entry_fee: number
  arena_reward_rate: number
  arena_value_bonus: number
  /** 决斗败者身价 − floor(身价 × 这个比例) */
  arena_value_loss: number

  ranking_cooldown: number
  ranking_base_reward: number
  ranking_win_bonus: number
  /** 排位对手的「身价」= 对手分数 × 这个数 */
  ranking_npc_value_scale: number
  /** 排位胜率 = 50% + 这个数 × log2(奴隶身价 ÷ 对手身价)，夹在 30% ~ 70% 之间，再乘当次事件的效果 */
  ranking_value_bonus: number
  ranking_tier_bonus_bronze: number
  ranking_tier_bonus_silver: number
  ranking_tier_bonus_gold: number
  ranking_tier_bonus_platinum: number
  ranking_tier_bonus_diamond: number

  transfer_fee_rate: number
  transfer_min_amount: number

  roulette_cooldown: number
  roulette_min_bet: number
  roulette_max_bet: number
  /** 押中红 / 黑的返还倍数（含本金） */
  roulette_red_black_payout: number
  /** 押中绿（开出 0）的返还倍数（含本金） */
  roulette_green_payout: number
  /** 赢的钱（返还 − 注）里抽多少进群奖池 */
  roulette_tax_rate: number

  weekly_reset_enabled: boolean
  reset_day: number
  reset_hour: number
  reset_minute: number
  reset_keep_nickname: boolean
  reset_base_value: number
  /** 身价下限 */
  min_value: number
  balance_value_threshold: number
  balance_value_slope: number
  balance_value_cap: number
  master_value_penalty: number
  direct_slave_value_bonus: number
  direct_slave_value_cap: number
  /** 贫困线：排除默认实时身价后，本期身价排最后这么多位；0 = 关闭 */
  poverty_count: number

  /** 群奖池分给身价榜第 1 / 2 / 3 名的比例（大于 0 的先归一化） */
  fund_payout_top1: number
  fund_payout_top2: number
  fund_payout_top3: number

  /** 上游的 ignoreCDUsers：所有冷却对他们无效 */
  ignore_cd_users: string[]
  /** 上游的 Bot 主人（e.isMaster）：没奴隶时按「尊贵的奴隶主」打工 */
  slaveowner_users: string[]

  use_image: boolean
  market_limit: number
  prune_weeks: number
}

const num = (title: string, def: number, extra: Record<string, unknown> = {}) => ({ type: 'number', title, default: def, ...extra })
const int = (title: string, def: number, extra: Record<string, unknown> = {}) => ({ type: 'integer', title, default: def, ...extra })
const rate = (title: string, def: number, extra: Record<string, unknown> = {}) => num(title, def, { minimum: 0, maximum: 1, ...extra })
const seconds = (title: string, def: number) => int(`${title}（秒）`, def, { minimum: 0 })

export const configSchema = {
  type: 'object',
  properties: {
    buyback_cooldown: seconds('赎身冷却', 86400),
    buyback_max_times: int('每周最多赎身次数', 3, { minimum: 1 }),
    buyback_premium_rate: num('赎身溢价（赎身价 = 身价 × (1 + 这个数)）', 0.5, { minimum: 0 }),
    buyback_master_rate: num('赎身时主人实得的身价倍数', 1, {
      minimum: 0,
      description: '赎身价里比它多出来的部分进群奖池；配得比溢价还高时按溢价封顶，不凭空多出钱',
    }),
    buyback_value_bonus: num('赎身后身价提升比例', 0.2, { minimum: 0 }),

    rob_cooldown: seconds('抢劫冷却', 600),
    rob_success_rate: rate('抢劫成功率（0-1）', 0.3),
    rob_penalty: rate('抢劫失败罚金比例（按余额，0-1）', 0.1, {
      description: '罚金 = min(余额 × 这个比例, 抢劫失败最多罚多少)，进群奖池',
    }),
    rob_loot_rate: rate('抢劫赃款比例（按对方余额，0-1）', 0.2, {
      description: '赃款 = min(对方余额 × 这个比例 × (1 − 对方防盗率), 单次抢劫最多抢走多少)',
    }),
    rob_max_loot: int('单次抢劫最多抢走多少金币', 200, { minimum: 0 }),
    rob_max_penalty: int('抢劫失败最多罚多少金币', 50, { minimum: 0 }),
    rob_master_loot_multi: rate('抢自己主人时的赃款倍率（0-1）', 0.5),
    rob_success_value_loss: num('抢劫成功时自己的身价下降比例', 0.05, { minimum: 0 }),
    rob_fail_value_loss: num('抢劫失败又拿不出罚款时的身价下降比例', 0.05, {
      minimum: 0,
      description: '失败先罚钱；罚金凑不满 1 金币就算没钱，改扣身价',
    }),

    work_cooldown: seconds('打工冷却', 3600),
    work_slaveowner_cooldown: seconds('尊贵的奴隶主打工冷却', 60),
    work_base_min: int('自己打工的基础工资下限', 10, { minimum: 0 }),
    work_base_max: int('自己打工的基础工资上限', 100, { minimum: 0 }),
    work_slave_base_min: int('奴隶打工的基础收入下限', 5, { minimum: 0 }),
    work_slave_base_max: int('奴隶打工的基础收入上限', 20, { minimum: 0 }),
    work_value_divisor_min: num('打工身价加成的除数（小：身价 ÷ 它 = 加成上限）', 8, {
      minimum: 0.01,
      description: '收入 = 基础工资 + randInt(身价 ÷ 大除数, 身价 ÷ 小除数)，自己打工和奴隶打工都按这个算',
    }),
    work_value_divisor_max: num('打工身价加成的除数（大：身价 ÷ 它 = 加成下限）', 15, { minimum: 0.01 }),
    work_value_gain_rate: rate('打工身价成长比例（每次 +身价 × 这个数）', 0.01),
    work_value_min_gain: num('每次打工至少涨多少身价', 1, { minimum: 0 }),
    work_owner_share: rate('奴隶打工收入里主人拿的比例（0-1）', 0.7, { description: '其余归奴隶自己' }),
    work_fail_value_loss: num('奴隶打工搞砸时掉的身价', 20, { minimum: 0 }),

    purchase_cooldown: seconds('购买冷却', 3600),
    purchase_tax_rate: rate('购买手续费率（按身价，0-1）', 0.1, { description: '买方另付，进群奖池' }),
    purchase_value_change: num('被买者身价变化比例（负数下降）', -0.05, { minimum: -1 }),

    auction_min_ratio: num('拍卖挂价下限（实时身价的倍数）', 0.5, {
      minimum: 0.01,
      description: '卖家挂价不能低于实时身价 × 这个数；挂出时校验一次',
    }),
    auction_max_ratio: num('拍卖挂价上限（实时身价的倍数）', 2, {
      minimum: 0.01,
      description: '卖家挂价不能高于实时身价 × 这个数；挂出时校验一次',
    }),
    auction_ttl: int('拍卖卡片有效期（秒）', 300, { minimum: 1 }),
    request_min_ratio: num('请求购买出价下限（实时身价的倍数）', 0.5, {
      minimum: 0.01,
      description: '求购价不能低于实时身价 × 这个数，不设上限',
    }),
    request_ttl: int('求购冻结有效期（秒）', 300, { minimum: 1 }),
    force_buy_ratio: num('强制购买价格倍数（按实时身价）', 2, {
      minimum: 0.01,
      description: '强制购买价格 = 实时身价 × 这个数，另付购买手续费',
    }),
    release_refund_rate: rate('放生返还比例（按奴隶实时身价，0-1）', 0.5, {
      description: '放生时按奴隶当时的实时身价返还给主人；贫困线跑路不返还',
    }),

    bank_initial_limit: int('银行初始计息额度', 1000, {
      minimum: 0,
      description: '余额里最多这么多钱生息，超出部分不计息（不限制持有）',
    }),
    bank_initial_level: int('银行初始信用等级', 1, { minimum: 1 }),
    bank_upgrade_price_multi: num('升级费用倍数', 1.2, { minimum: 1 }),
    bank_limit_increase_multi: num('计息额度增长倍数', 1.25, { minimum: 1 }),
    bank_initial_upgrade_price: int('初始升级费用', 100, { minimum: 1 }),
    bank_interest_rate: rate('每小时利率（0-1）', 0.01),
    bank_max_interest_hours: int('最多计息小时数', 24, { minimum: 1 }),
    bank_protect_per_level: rate('每级信用的防盗率（0-1）', 0.1, { description: '防盗率 = min(防盗率上限, 信用等级 × 这个数)' }),
    bank_protect_max: rate('防盗率上限（0-1）', 0.8),

    training_cooldown: seconds('训练冷却', 7200),
    training_success_rate: rate('训练成功率（0-1）', 0.7),
    training_cost_rate: rate('训练费用比例（按奴隶身价）', 0.1),
    training_value_increase_rate: num('训练成功身价提升比例', 0.2, { minimum: 0 }),

    arena_cooldown: seconds('决斗冷却', 7200),
    arena_entry_fee: int('决斗参赛费用', 50, { minimum: 0 }),
    arena_reward_rate: num('获胜奖励比例（按参赛费用）', 0.2, { minimum: 0 }),
    arena_value_bonus: num('获胜者身价提升比例', 0.1, { minimum: 0 }),
    arena_value_loss: num('决斗败者身价下降比例', 0.05, { minimum: 0 }),

    ranking_cooldown: seconds('排位赛冷却', 3600),
    ranking_base_reward: int('排位赛基础奖励金币', 10, { minimum: 0 }),
    ranking_win_bonus: num('排位赛胜利额外奖励比例', 0.2, { minimum: 0 }),
    ranking_npc_value_scale: num('排位对手身价倍率（对手身价 = 对手分数 × 这个数）', 0.1, { minimum: 0 }),
    ranking_value_bonus: num('排位胜率受身价影响的强度', 0.2, {
      minimum: 0,
      description: '胜率 = 50% + 这个数 × log2(奴隶身价 ÷ 对手身价)，夹在 30% ~ 70% 之间，再乘当次事件的效果',
    }),
    ranking_tier_bonus_bronze: num('青铜段位奖励倍率', 1, { minimum: 0 }),
    ranking_tier_bonus_silver: num('白银段位奖励倍率', 1.2, { minimum: 0 }),
    ranking_tier_bonus_gold: num('黄金段位奖励倍率', 1.5, { minimum: 0 }),
    ranking_tier_bonus_platinum: num('铂金段位奖励倍率', 2, { minimum: 0 }),
    ranking_tier_bonus_diamond: num('钻石段位奖励倍率', 3, { minimum: 0 }),

    transfer_fee_rate: rate('转账手续费率（0-1）', 0.1),
    transfer_min_amount: int('最低转账金额', 100, { minimum: 0 }),

    roulette_cooldown: seconds('轮盘冷却', 60),
    roulette_min_bet: int('轮盘最低下注', 100, { minimum: 1 }),
    roulette_max_bet: int('轮盘最高下注', 5000, { minimum: 1 }),
    roulette_red_black_payout: num('押红/黑押中时的返还倍数（含本金）', 2, { minimum: 1 }),
    roulette_green_payout: num('押绿押中时的返还倍数（含本金）', 36, { minimum: 1 }),
    roulette_tax_rate: rate('赢钱抽成进群奖池的比例（0-1）', 0.05),

    weekly_reset_enabled: {
      type: 'boolean',
      title: '每周重置',
      description: '到点后本群的第一条命令开启新的一周：所有人回到初始状态，上周排行榜留一份可查。只重置用过的群，不用定时推送',
      default: true,
    },
    reset_day: int('重置日（0=周日，1=周一 … 6=周六，北京时间）', 1, { minimum: 0, maximum: 6 }),
    reset_hour: int('重置小时（0-23）', 0, { minimum: 0, maximum: 23 }),
    reset_minute: int('重置分钟（0-59）', 0, { minimum: 0, maximum: 59 }),
    reset_keep_nickname: { type: 'boolean', title: '重置时保留昵称', default: true },
    reset_base_value: int('重置后的基础身价', 100, { minimum: 0 }),
    min_value: int('身价下限', 10, { minimum: 0 }),
    balance_value_threshold: num('实时身价的金币余额基准', 500, { minimum: 0 }),
    balance_value_slope: num('与基准每差 1 金币，实时身价变动多少', 0.02, { minimum: 0, description: '设为 0 关闭余额浮动' }),
    balance_value_cap: num('余额浮动的加减上限', 20, { minimum: 0, description: '加减绝对值均不超过此数；设为 0 关闭余额浮动' }),
    master_value_penalty: num('自己有主人时扣减的实时身价', 8, { minimum: 0, description: '与直属人数和余额浮动叠加；设为 0 关闭此扣减' }),
    direct_slave_value_bonus: num('每名直属奴隶增加的实时身价', 3, { minimum: 0, description: '只计本群本期直属；设为 0 关闭加成' }),
    direct_slave_value_cap: num('直属奴隶增加实时身价的上限', 12, { minimum: 0, description: '与余额浮动上限分开；设为 0 关闭加成' }),
    poverty_count: int('贫困线人数', 3, {
      minimum: 0,
      description: '排除等于新人默认实时身价的人，再取本期倒数 N 位（并列都算）：不能购买奴隶，名下的奴隶会跑路。0 = 关闭',
    }),

    fund_payout_top1: num('群奖池发给身价榜第 1 名的比例', 0.5, { minimum: 0 }),
    fund_payout_top2: num('群奖池发给身价榜第 2 名的比例', 0.3, { minimum: 0 }),
    fund_payout_top3: num('群奖池发给身价榜第 3 名的比例', 0.2, { minimum: 0 }),

    ignore_cd_users: {
      type: 'array',
      title: '无视冷却的用户 openid',
      description: '在群里发内置插件的 /sid 可以查到自己的 openid',
      items: { type: 'string' },
      default: [],
    },
    slaveowner_users: {
      type: 'array',
      title: '尊贵的奴隶主 openid',
      description: '没有奴隶时打工按奴隶主算：收入更高、冷却按上面的「尊贵的奴隶主打工冷却」',
      items: { type: 'string' },
      default: [],
    },

    use_image: {
      type: 'boolean',
      title: '用图片回复',
      description: '打工报告、一键训练、排行榜、市场、帮助等用内置 T2I 插件渲染成图；关掉或渲染失败时发文字',
      default: true,
    },
    market_limit: int('奴隶市场最多展示几人（按基础身价从高到低）', 100, { minimum: 1, maximum: 300 }),
    prune_weeks: int('清理多少周没玩过的玩家数据（0 = 不清理）', 4, { minimum: 0 }),
  },
}

export const defaultConfig: Config = Object.fromEntries(
  Object.entries(configSchema.properties).map(([k, v]) => [k, (v as { default: unknown }).default]),
) as unknown as Config
