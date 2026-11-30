import type { OutgoingMessage, PluginContext } from '@qqbot/sdk'
import type { Config } from './config.js'
import type { Game, GameReply } from './game.js'
import { nameOf } from './model.js'
import { boardHtml, rankingHtml, renderImage } from './render.js'
import { type BankEntry, type Board, type BoardEntry, type PrizeWinner, loadGroupPlayers } from './store.js'
import { amount } from './text.js'
import { formatBeijing, isoWeek } from './time.js'

function rankingLines(title: string, rows: Array<{ name: string; text: string; rank?: number }>): string {
  if (!rows.length) return `${title}：暂无数据`
  const lines = rows.map((r, i) => {
    const chars = Array.from(r.name)
    const name = chars.length > 8 ? `${chars.slice(0, 8).join('')}…` : r.name
    return `${r.rank ?? i + 1}. ${name} · ${r.text}`
  })
  return [title, ...lines].join('\n')
}

const coins = (e: BoardEntry) => ({ name: e.name, text: `${amount(e.n)} 金币` })
const worth = (e: BoardEntry) => ({ name: e.name, text: `身价 ${amount(e.n)}` })
const slaves = (e: BoardEntry) => ({ name: e.name, text: `${amount(e.n)} 人` })
const credit = (e: BankEntry) => ({ name: e.name, text: `Lv.${e.level}` })
const prize = (w: PrizeWinner) => ({ name: w.name, text: `${amount(w.amount)} 金币`, rank: w.rank })

function boardTitle(b: Board): string {
  const { year, week } = isoWeek(b.startedAt)
  return `${year}年第${week}周排行榜回顾`
}

/** 换期回顾（上游 showLastWeekRankingsAfterReset，原来是连发 4 条）：自动换期后附在那条命令最前面 */
export function recapText(b: Board): string {
  return [
    `新一周 · 已重置 ${amount(b.playerCount)} 名玩家`,
    boardTitle(b),
    '',
    rankingLines('上周金币榜 · 前 5', b.currency.slice(0, 5).map(coins)),
    '',
    rankingLines('上周身价榜 · 前 5', b.value.slice(0, 5).map(worth)),
    '',
    // 升级前存的榜没有 prize，当空的算
    b.prize
      ? `${rankingLines(`上周群奖池 · 共 ${amount(b.prize.total)} 金币`, b.prize.winners.map(prize))}\n领奖：/领取利息`
      : '上周群奖池：无奖金',
    '',
    '完整榜单：/上周排行榜',
  ].join('\n')
}

/** 上周排行榜：上游连发 6 条文字，超过被动回复 5 条的上限，这里合成一张图（渲染失败发一条文字） */
export async function lastWeekBoard(ctx: PluginContext<Config>, botId: string, board: Board | null, header = ''): Promise<GameReply> {
  if (!board) return '上周排行榜：暂无记录，换期后可查看。'
  const title = `🏆 ${boardTitle(board)}`
  const subtitle = `${formatBeijing(board.startedAt)} – ${formatBeijing(board.endedAt)} · 参与玩家 ${board.playerCount} 人`
  const sections = [
    { title: '💰 金币排行榜', rows: board.currency.map((e) => ({ id: e.id, name: e.name, value: `${e.n}` })) },
    { title: '💎 身价排行榜', rows: board.value.map((e) => ({ id: e.id, name: e.name, value: `${e.n}` })) },
    { title: '👥 奴隶数量排行榜', rows: board.slaves.map((e) => ({ id: e.id, name: e.name, value: `${e.n}个` })) },
    { title: '🏦 信用等级排行榜', rows: board.bank.map((e) => ({ id: e.id, name: e.name, value: `Lv.${e.level}` })) },
  ]
  if (board.prize) {
    sections.push({ title: `🎁 群奖池（共${board.prize.total}金币）`, rows: board.prize.winners.map((w) => ({ id: w.id, name: w.name, value: `${w.amount}` })) })
  }
  const url = await renderImage(ctx, boardHtml(botId, title, subtitle, sections))
  const out: OutgoingMessage[] = []
  if (header) out.push(header)
  if (url) {
    out.push({ image: { url } })
  } else {
    out.push(
      [
        `上周排行榜 · ${boardTitle(board).replace('排行榜回顾', '')}`,
        `重置：${formatBeijing(board.endedAt)} · ${amount(board.playerCount)} 人参与`,
        '',
        rankingLines('金币榜', board.currency.map(coins)),
        '',
        rankingLines('身价榜', board.value.map(worth)),
        '',
        rankingLines('奴隶数量榜', board.slaves.map(slaves)),
        '',
        rankingLines('信用等级榜', board.bank.map(credit)),
        '',
        board.prize
          ? `${rankingLines(`群奖池 · 共 ${amount(board.prize.total)} 金币`, board.prize.winners.map(prize))}\n领奖：/领取利息`
          : '群奖池：无奖金',
      ].join('\n'),
    )
  }
  return out
}

/** 奴隶身价 / 资金排行榜（上游 rankings.js）：本期前 15 */
export async function currentRanking(game: Game, type: 'value' | 'currency'): Promise<GameReply> {
  const label = type === 'value' ? '身价' : '资金'
  const players = (await loadGroupPlayers(game.db, game.groupId, game.group.season, game.cfg))
    .sort((a, b) => b[type] - a[type])
    .slice(0, 15)
  const rows = players.map((p) => ({ id: p.id, name: nameOf(p), value: p[type] }))
  const url = await renderImage(game.ctx, rankingHtml(game.session.botId, label, rows))
  if (url) return { image: { url } }
  return rankingLines(`本期${label}排行榜`, rows.map((r) => ({ name: r.name, text: type === 'value' ? `身价 ${amount(r.value)}` : `${amount(r.value)} 金币` })))
}
