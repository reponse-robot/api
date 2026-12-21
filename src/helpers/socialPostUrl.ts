// ============================================================================
// Helpers puros para link/ID de post social (Instagram e Facebook).
//
// Instagram: extrai shortcode de /p/<code>, /reel/<code>, /tv/<code> e converte
// shortcode → media ID pelo alfabeto base64 custom da Instagram
// (A-Z a-z 0-9 - _). A conversão é um FALLBACK documentado (não é fonte
// oficial da Meta); a fonte principal é casar o permalink com os posts
// recentes de `/{ig-user-id}/media`.
//
// Facebook: extrai IDs de /posts/<id>, /permalink.php?story_fbid=...&id=... e
// /photo.php?fbid=...; IDs numéricos sem `_` são combinados como
// `<pageId>_<postId>` usando o id da página da URL ou o externalId da conta.
// ============================================================================

export const INSTAGRAM_SHORTCODE_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

const SHORTCODE_DIGITS = new Map<string, number>(
  [...INSTAGRAM_SHORTCODE_ALPHABET].map((char, index) => [char, index]),
)

function parseHttpUrl(value: string): URL | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url
}

function hostMatches(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase()
  return host === domain || host.endsWith(`.${domain}`)
}

export type InstagramPostKind = 'p' | 'reel' | 'tv'

export interface InstagramPostRef {
  shortcode: string
  kind: InstagramPostKind
}

const INSTAGRAM_SHORTCODE_RE = /^[A-Za-z0-9_-]{4,64}$/

/**
 * Extrai `{ kind, shortcode }` de uma URL de post do Instagram
 * (`/p/<code>`, `/reel/<code>`, `/tv/<code>` — com/sem barra final e query
 * string, em `instagram.com` ou subdomínios). Retorna null para URL inválida,
 * outro host ou path que não seja post.
 */
export function parseInstagramShortcodeFromUrl(value: string): InstagramPostRef | null {
  const url = parseHttpUrl(value)
  if (!url || !hostMatches(url.hostname, 'instagram.com')) return null
  const match = /^\/(p|reel|tv)\/([^/]+)(?:\/|$)/.exec(url.pathname)
  if (!match) return null
  const kind = match[1] as InstagramPostKind
  const shortcode = match[2] ?? ''
  if (!INSTAGRAM_SHORTCODE_RE.test(shortcode)) return null
  return { shortcode, kind }
}

/** Extrai apenas o shortcode de um permalink do Instagram (ou null). */
export function extractInstagramShortcodeFromPermalink(permalink: unknown): string | null {
  if (typeof permalink !== 'string' || !permalink.trim()) return null
  return parseInstagramShortcodeFromUrl(permalink)?.shortcode ?? null
}

/**
 * Converte shortcode Instagram → media ID (string numérica) pelo algoritmo
 * base64 custom. Retorna null para shortcode vazio ou com caractere fora do
 * alfabeto. É um fallback; use o permalink dos posts recentes como fonte
 * principal.
 */
export function instagramShortcodeToMediaId(shortcode: string): string | null {
  const trimmed = shortcode.trim()
  if (!trimmed) return null
  let id = 0n
  for (const char of trimmed) {
    const digit = SHORTCODE_DIGITS.get(char)
    if (digit === undefined) return null
    id = id * 64n + BigInt(digit)
  }
  return id.toString()
}

/** Inverso de `instagramShortcodeToMediaId` (útil para testes/diagnóstico). */
export function instagramMediaIdToShortcode(mediaId: string): string | null {
  const trimmed = mediaId.trim()
  if (!/^\d+$/.test(trimmed)) return null
  let value = BigInt(trimmed)
  if (value === 0n) return INSTAGRAM_SHORTCODE_ALPHABET[0] ?? 'A'
  const chars: string[] = []
  while (value > 0n) {
    const digit = Number(value % 64n)
    chars.push(INSTAGRAM_SHORTCODE_ALPHABET[digit] ?? '')
    value /= 64n
  }
  return chars.reverse().join('')
}

export type FacebookPostUrlKind = 'posts' | 'permalink' | 'photo'

export interface FacebookPostUrlParts {
  kind: FacebookPostUrlKind
  /** ID bruto extraído da URL (numérico ou `<pageId>_<postId>`). */
  rawPostId: string
  /** `id` da página em `permalink.php`, quando numérico/alfanumérico. */
  pageId: string | null
}

const FACEBOOK_ID_RE = /^[A-Za-z0-9_]+$/

/**
 * Extrai os dados de post de URLs conhecidas do Facebook:
 * - `/posts/<id>` (inclusive `/<pagina>/posts/<id>`);
 * - `/permalink.php?story_fbid=<postId>&id=<pageId>`;
 * - `/photo.php?fbid=<postId>`.
 */
export function parseFacebookPostUrl(value: string): FacebookPostUrlParts | null {
  const url = parseHttpUrl(value)
  if (!url || !hostMatches(url.hostname, 'facebook.com')) return null
  const path = url.pathname.replace(/\/+$/, '') || '/'

  const postsMatch = /\/posts\/([^/]+)/.exec(path)
  if (postsMatch?.[1]) {
    let raw = postsMatch[1]
    try {
      raw = decodeURIComponent(raw)
    } catch {
      return null
    }
    raw = raw.trim()
    if (FACEBOOK_ID_RE.test(raw)) {
      return { kind: 'posts', rawPostId: raw, pageId: null }
    }
  }

  if (path === '/permalink.php' || path.endsWith('/permalink.php')) {
    const story = (url.searchParams.get('story_fbid') ?? '').trim()
    const page = (url.searchParams.get('id') ?? '').trim()
    if (story && FACEBOOK_ID_RE.test(story)) {
      return {
        kind: 'permalink',
        rawPostId: story,
        pageId: page && FACEBOOK_ID_RE.test(page) ? page : null,
      }
    }
  }

  if (path === '/photo.php' || path.endsWith('/photo.php')) {
    const fbid = (url.searchParams.get('fbid') ?? '').trim()
    if (fbid && FACEBOOK_ID_RE.test(fbid)) {
      return { kind: 'photo', rawPostId: fbid, pageId: null }
    }
  }

  return null
}

/**
 * Resolve o ID de post do Facebook a partir das partes da URL:
 * - se já vier `<pageId>_<postId>`, mantém;
 * - se for numérico/curto sem `_`, combina `<pageId>_<raw>` usando o `id` da
 *   URL (`permalink.php`) ou o `externalId` da conta;
 * - sem pageId disponível, devolve o ID bruto.
 */
export function resolveFacebookPostId(
  parts: FacebookPostUrlParts | null | undefined,
  pageExternalId: string | null | undefined,
): string | null {
  if (!parts) return null
  const raw = parts.rawPostId.trim()
  if (!raw || !FACEBOOK_ID_RE.test(raw)) return null
  if (raw.includes('_')) return raw
  const page = (parts.pageId ?? pageExternalId ?? '').trim()
  if (page && FACEBOOK_ID_RE.test(page) && !raw.startsWith(`${page}_`)) {
    return `${page}_${raw}`
  }
  return raw
}

/**
 * ID puro (sem URL): numérico/composite do Instagram/Facebook e IDs
 * alfanuméricos com ao menos um dígito (evita tratar palavras comuns como ID).
 */
export function isPurePostId(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('://') || /\s/.test(trimmed)) return false
  return /^(?=.*\d)[A-Za-z0-9_-]{3,120}$/.test(trimmed)
}
