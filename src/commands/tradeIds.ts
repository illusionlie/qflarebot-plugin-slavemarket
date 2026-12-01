/**
 * 交易卡片的按钮 ID。QQ 要求一张键盘内 ID 唯一，SDK 又按 ID 精确匹配；
 * 拍卖卡片用一个，求购卡片每个请求「接受/拒绝」两个，所以准备够 5 条求购的 10 个。
 * 全部映射到同一个处理器，靠按钮数据区分。
 */
export const TRADE_BUTTON_IDS = [
  'slave_trade_1',
  'slave_trade_2',
  'slave_trade_3',
  'slave_trade_4',
  'slave_trade_5',
  'slave_trade_6',
  'slave_trade_7',
  'slave_trade_8',
  'slave_trade_9',
  'slave_trade_10',
] as const
