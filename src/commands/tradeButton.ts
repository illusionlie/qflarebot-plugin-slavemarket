import type { ButtonInput, OutgoingMessage } from '@qqbot/sdk'
import type { Config } from '../config.js'
import { auctionButton } from './auction.js'
import { requestButton } from './request.js'
import { TRADE_BUTTON_IDS } from './tradeIds.js'

/** 拍卖和求购共用这组按钮 ID，按数据前缀分派 */
async function tradeButton(input: ButtonInput<Config>): Promise<OutgoingMessage[] | number | string> {
  const data = input.buttonData
  if (data.startsWith('auc:')) return auctionButton(input)
  if (data.startsWith('req:')) return requestButton(input)
  return 1
}

export const buttons = Object.fromEntries(TRADE_BUTTON_IDS.map((id) => [id, tradeButton]))
