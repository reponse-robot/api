import { env } from '../../config/env.ts'

/** Lista de e-mails que sempre são administradores (ADMIN_EMAILS). */
export function adminEmailList(): string[] {
  return (env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
}

export function isAdminEmail(email: string): boolean {
  return adminEmailList().includes(email.trim().toLowerCase())
}
