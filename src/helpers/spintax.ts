export interface TemplateVars {
  nome?: string
  username?: string
  link?: string
  [key: string]: string | undefined
}

const SPINTAX_PATTERN = /\{([^{}]+)\}/

/**
 * Resolve spintax no formato `{opção 1|opção 2|opção 3}` escolhendo uma
 * alternativa aleatória. Suporta grupos aninhados até um limite seguro.
 */
export function resolveSpintax(template: string, random: () => number = Math.random): string {
  // Protege variáveis `{{nome}}` para que não sejam confundidas com spintax.
  const variables: string[] = []
  let result = template.replace(/\{\{[^{}]+\}\}/g, (match) => {
    const index = variables.push(match) - 1
    return `\u0000${index}\u0000`
  })

  for (let depth = 0; depth < 8; depth += 1) {
    const match = SPINTAX_PATTERN.exec(result)
    if (!match) break
    const options = (match[1] ?? '').split('|')
    const picked = options[Math.floor(random() * options.length)] ?? options[0] ?? ''
    result = result.slice(0, match.index) + picked + result.slice(match.index + match[0].length)
  }

  return result.replace(/\u0000(\d+)\u0000/g, (_full, index: string) => variables[Number(index)] ?? '')
}

/**
 * Escolhe um dos templates cadastrados, resolve o spintax e substitui as
 * variáveis `{{nome}}`, `{{username}}` e `{{link}}`.
 */
export function renderTemplate(
  templates: string[],
  vars: TemplateVars,
  random: () => number = Math.random,
): string {
  const available = templates.filter((template) => template.trim().length > 0)
  if (available.length === 0) return ''
  const picked = available[Math.floor(random() * available.length)] ?? available[0] ?? ''
  let rendered = resolveSpintax(picked, random)
  rendered = rendered.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (full, key: string) => {
    const value = vars[key] ?? vars[key.toLowerCase()]
    return value === undefined ? full : value
  })
  return rendered.trim()
}

/** Valida se o spintax está balanceado (chaves abertas/fechadas). */
export function isValidSpintax(template: string): boolean {
  let depth = 0
  for (const char of template) {
    if (char === '{') depth += 1
    if (char === '}') depth -= 1
    if (depth < 0) return false
  }
  return depth === 0
}
