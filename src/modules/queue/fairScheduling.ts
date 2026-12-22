/**
 * Ordenação justa da fila FIFO: em vez de processar tudo do usuário mais
 * antigo de uma vez, intercala usuários (rodízio) e, dentro de cada usuário,
 * alterna entre os posts dele. Assim um lote grande de um usuário/post não
 * faz os demais esperarem.
 *
 * A ordem de chegada (createdAt) continua valendo:
 *  - usuários entram no rodízio na ordem do item mais antigo;
 *  - posts de um usuário entram no rodízio na ordem do item mais antigo;
 *  - dentro de cada post a ordem é FIFO.
 */
export interface FairQueueCandidate {
  userId: string
  postId: string
  createdAt: number
}

/** Extrai o ID do post do payload de comentário (Instagram `media.id` / Facebook `post_id`). */
export function payloadPostId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  const media = record['media']
  if (media && typeof media === 'object' && !Array.isArray(media)) {
    const mediaId = (media as Record<string, unknown>)['id']
    if (typeof mediaId === 'string' && mediaId.trim()) return mediaId.trim()
  }
  const postId = record['post_id']
  if (typeof postId === 'string' && postId.trim()) return postId.trim()
  return null
}

export function orderFairBatch<T extends FairQueueCandidate>(
  items: readonly T[],
  limit: number,
): T[] {
  const max = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 0))
  if (max === 0 || items.length === 0) return []

  const sorted = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.createdAt - b.item.createdAt || a.index - b.index)
    .map((entry) => entry.item)

  const users = new Map<string, Map<string, T[]>>()
  for (const item of sorted) {
    let posts = users.get(item.userId)
    if (!posts) {
      posts = new Map<string, T[]>()
      users.set(item.userId, posts)
    }
    let list = posts.get(item.postId)
    if (!list) {
      list = []
      posts.set(item.postId, list)
    }
    list.push(item)
  }

  const userStates = [...users.values()].map((posts) => ({
    postQueues: [...posts.values()].map((postItems) => ({ items: postItems, index: 0 })),
    postPointer: 0,
  }))

  const result: T[] = []
  while (result.length < max) {
    let pickedInRound = false
    for (const user of userStates) {
      if (result.length >= max) break
      const queueCount = user.postQueues.length
      if (queueCount === 0) continue
      for (let step = 0; step < queueCount; step += 1) {
        const queue = user.postQueues[(user.postPointer + step) % queueCount]
        if (!queue || queue.index >= queue.items.length) continue
        const item = queue.items[queue.index]
        queue.index += 1
        user.postPointer = (user.postPointer + step + 1) % queueCount
        if (item) {
          result.push(item)
          pickedInRound = true
        }
        break
      }
    }
    if (!pickedInRound) break
  }
  return result
}
