const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

/** 只格式化消息里的数字，不用于指令参数或账目。 */
export function amount(n: number): string {
  return number.format(n)
}
