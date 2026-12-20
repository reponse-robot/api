export type UserType = 'user' | 'admin'
export type UserStatus = 'active' | 'inactive' | 'blocked'

export interface TokenPayload {
  sub: string
  type?: UserType
  /** Compatibilidade com tokens emitidos antes da troca para `type`. */
  role?: UserType
}

/**
 * Contexto de acesso resolvido no banco a cada requisição protegida.
 * Nada de confiar no token para status, plano ou nível.
 */
export interface RequestAuth {
  sub: string
  type: UserType
  plan?: string
  status?: UserStatus
  emailVerified?: boolean
}

export interface PublicUser {
  id: string
  name: string
  email: string
  type: UserType
  /** Espelho legado para clientes antigos. */
  role: UserType
  plan: string
  emailVerified: boolean
  status: UserStatus
  weeklyEmailEnabled: boolean
}
