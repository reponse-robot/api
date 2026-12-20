import crypto from 'node:crypto'

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const LOWER = 'abcdefghijkmnopqrstuvwxyz'
const DIGITS = '23456789'
const SYMBOLS = '!@#$%&*'
const ALL = `${UPPER}${LOWER}${DIGITS}${SYMBOLS}`

function pick(group: string): string {
  return group.charAt(crypto.randomInt(0, group.length))
}

/**
 * Gera uma senha forte e aleatória (criptograficamente segura) para contas
 * criadas automaticamente por compra ou pelo painel administrativo.
 * Garante ao menos uma maiúscula, uma minúscula, um dígito e um símbolo.
 */
export function generatePassword(length = 14): string {
  const size = Math.max(12, Math.floor(Number.isFinite(length) ? length : 14))
  const chars: string[] = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)]
  while (chars.length < size) chars.push(pick(ALL))

  // Fisher-Yates com randomInt para não deixar os grupos em posições fixas.
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(0, index + 1)
    const current = chars[index] as string
    chars[index] = chars[swapIndex] as string
    chars[swapIndex] = current
  }

  return chars.join('')
}
