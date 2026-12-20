import { env } from '../../config/env.ts'
import { adminEmailList } from './adminEmails.ts'
import { normalizePlanCode } from '../../constants/planAccess.ts'
import tb_users from '../../domains/schemas/tb_users.ts'

let migrationDone = false

/**
 * Migração idempotente do antigo `role` para o campo `type` (admin|user).
 * - O `type` passa a ser a fonte de verdade.
 * - O campo legado `role` é removido do documento.
 * - E-mails de ADMIN_EMAILS sempre viram admin (e o dono ganha Pro).
 * - Contas que viraram admin pelo antigo "primeiro usuário vira admin" são
 *   rebaixadas, garantindo que cadastro público nunca dê acesso à gestão.
 */
export async function migrateUserTypes(): Promise<void> {
  if (migrationDone) return
  migrationDone = true

  const users = await tb_users.collection.find({}).toArray()
  for (const user of users) {
    const legacy = String(user['role'] ?? '').toLowerCase()
    const type = user['type'] === 'admin' ? 'admin' : user['type'] === 'user' ? 'user' : legacy === 'admin' ? 'admin' : 'user'

    const patch: Record<string, unknown> = {}
    if (user['type'] !== type) patch['type'] = type
    if ('role' in user) patch['role'] = ''
    if (Object.keys(patch).length === 0) continue

    const update: Record<string, unknown> = {}
    if (patch['type']) update['$set'] = { type: patch['type'] }
    if (patch['role'] === '') update['$unset'] = { role: '' }

    await tb_users.collection.updateOne({ id: user['id'] }, update)
  }

  await syncAdminEmails()

  // Status antigo `disabled` passa a se chamar `blocked`.
  const blocked = await tb_users.collection.updateMany({ status: 'disabled' }, { $set: { status: 'blocked' } })
  if (blocked.modifiedCount > 0) {
    console.log(`[usuarios] ${blocked.modifiedCount} conta(s) migrada(s) de disabled para blocked.`)
  }

  // Contas criadas antes da confirmação de e-mail já usavam o sistema:
  // marcamos como verificadas apenas quem ainda não tem o campo (nunca os
  // novos cadastros, que nascem com `emailVerified: false`).
  const legacy = await tb_users.collection.updateMany(
    { emailVerified: { $exists: false } },
    { $set: { emailVerified: true } },
  )
  if (legacy.modifiedCount > 0) {
    console.log(`[usuarios] ${legacy.modifiedCount} conta(s) antiga(s) marcada(s) como e-mail confirmado.`)
  }
}

async function syncAdminEmails(): Promise<void> {
  const emails = adminEmailList()
  if (emails.length === 0) return

  for (const email of emails) {
    const user = await tb_users.findOne({ email }).lean()
    if (!user) continue

    const patch: Record<string, unknown> = {}
    if (user.type !== 'admin') patch['type'] = 'admin'
    if (user.status !== 'active') patch['status'] = 'active'
    if (user.emailVerified !== true) patch['emailVerified'] = true
    if (normalizePlanCode(user.plan) === 'free') {
      patch['plan'] = 'pro'
      patch['manualAccess'] = true
      patch['planSource'] = 'admin'
      patch['planUpdatedAt'] = new Date()
    }

    if (Object.keys(patch).length > 0) {
      await tb_users.collection.updateOne({ id: user['id'] }, { $set: patch })
    }
  }

  await demoteUnauthorizedAdmins(emails)
}

async function demoteUnauthorizedAdmins(emails: string[]): Promise<void> {
  const filter: Record<string, unknown> = {
    type: 'admin',
    email: { $nin: emails },
  }

  // Sem ADMIN_STRICT, remove apenas os admins criados pelo antigo cadastro
  // "primeiro usuário vira admin" (plano free, sem concessão manual do painel).
  if (!env.ADMIN_STRICT) {
    filter['plan'] = 'free'
    filter['planSource'] = { $ne: 'admin' }
    filter['manualAccess'] = { $ne: true }
  }

  const result = await tb_users.collection.updateMany(filter, { $set: { type: 'user' } })
  if (result.modifiedCount > 0) {
    console.warn(`[usuarios] ${result.modifiedCount} admin(s) fora de ADMIN_EMAILS rebaixado(s) para usuário.`)
  }
}
