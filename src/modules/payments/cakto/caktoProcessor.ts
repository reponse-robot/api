import bcrypt from 'bcrypt'
import crypto from 'node:crypto'
import tb_users from '../../../domains/schemas/tb_users.ts'
import tb_plans from '../../../domains/schemas/tb_plans.ts'
import tb_subscriptions from '../../../domains/schemas/tb_subscriptions.ts'
import tb_automationRules from '../../../domains/schemas/tb_automationRules.ts'
import type { SubscriptionStatus } from '../../../domains/schemas/tb_subscriptions.ts'
import { env } from '../../../config/env.ts'
import { isAllowedCaktoPlanCode, normalizeCaktoPlanCode } from './caktoPlanResolver.ts'
import { sendEmailVerificationEmail, notifyAdmin } from '../../../helpers/email.ts'
import { generatePassword } from '../../../helpers/password.ts'
import { isAdminEmail } from '../../users/adminEmails.ts'
import { acquireUserLock } from '../../socialAccounts/userLockService.ts'
import CaktoEventRepository from './caktoEventRepository.ts'
import CaktoMappingRepository from './caktoMappingRepository.ts'
import {
  CaktoProcessorCore,
  type CaktoProcessorDeps,
  type CaktoProcessResult,
  type CaktoSubscriptionRecord,
  type CaktoUserRecord,
} from './caktoProcessorCore.ts'

// ============================================================================
// Fachada estática do processador Cakto: fila FIFO em memória + deps reais
// (MongoDB/Mongoose, BCrypt, e-mail, locks). O núcleo testável fica em
// `caktoProcessorCore.ts`.
// ============================================================================

const defaultDeps: CaktoProcessorDeps = {
  events: {
    claimForProcessing: (id) => CaktoEventRepository.claimForProcessing(id),
    ownsClaim: (id, token) => CaktoEventRepository.ownsClaim(id, token),
    markResult: (id, token, input) => CaktoEventRepository.markResult(id, token, input),
    getById: (id) => CaktoEventRepository.getById(id),
    listPendingIds: (limit) => CaktoEventRepository.listPendingIds(limit),
    findPendingLifecycleEventIds: (input) =>
      CaktoEventRepository.findPendingLifecycleEventIds(input),
  },
  mappings: {
    findActiveMapping: (kind, externalId) =>
      CaktoMappingRepository.findActiveMapping(kind, externalId),
  },
  plans: {
    isActivePaid: async (planCode) => {
      if (!isAllowedCaktoPlanCode(planCode)) return false
      const planDoc = await tb_plans.findOne({ code: planCode, active: true }).lean()
      return Boolean(planDoc)
    },
  },
  users: {
    findByEmail: async (email) =>
      (await tb_users.findOne({ email }).lean()) as unknown as CaktoUserRecord | null,
    findById: async (id) =>
      (await tb_users.findOne({ id }).lean()) as unknown as CaktoUserRecord | null,
    create: async (input) => {
      if (!isAllowedCaktoPlanCode(input.plan)) {
        throw new Error('O webhook Cakto só concede os planos pagos criador, pro ou agencia.')
      }
      const plan = normalizeCaktoPlanCode(input.plan)
      const placeholderPassword = generatePassword(24)
      const passwordHash = await bcrypt.hash(placeholderPassword, 10)
      const verificationToken = crypto.randomBytes(32).toString('hex')
      const verificationTokenHash = crypto.createHash('sha256').update(verificationToken).digest('hex')
      const verificationExpires = new Date(Date.now() + 30 * 60 * 1000)
      const name = input.name || input.email.split('@')[0] || 'Cliente DMGo'
      const created = await tb_users.create({
        name,
        email: input.email,
        passwordHash,
        type: isAdminEmail(input.email) ? 'admin' : 'user',
        plan,
        status: 'inactive',
        emailVerified: false,
        emailVerificationTokenHash: verificationTokenHash,
        emailVerificationExpires: verificationExpires,
        manualAccess: false,
        accessExpiresAt: null,
        accessExpiredAt: null,
        planExpiryNotifiedFor: null,
        planSource: 'webhook',
        planUpdatedAt: new Date(),
      })
      return {
        user: created.toObject() as unknown as CaktoUserRecord,
        verificationUrl: `${env.APP_URL.replace(/\/$/, '')}/validate?token=${verificationToken}`,
      }
    },
    updatePlan: async (id, plan, now, options) => {
      // Pagamento reativa o plano e encerra o estado de vencido/Gift. As
      // automações NUNCA são religadas aqui: quem estava sem acesso paga e
      // precisa reativá-las manualmente; quem já estava ativo (renovação)
      // mantém as que já tinha ligadas.
      await tb_users.updateOne(
        { id },
        {
          $set: {
            plan,
            manualAccess: false,
            accessExpiresAt: null,
            accessExpiredAt: null,
            planExpiryNotifiedFor: null,
            planSource: 'webhook',
            planUpdatedAt: now,
          },
        },
      )
      if (options?.wasInactive === true) {
        await tb_automationRules.updateMany({ userId: id, isActive: true }, { $set: { isActive: false } })
      }
    },
    updatePlanSource: async (id, now) => {
      await tb_users.updateOne({ id }, { $set: { planSource: 'webhook', planUpdatedAt: now } })
    },
    downgradeToFree: async (id, now) => {
      await tb_users.updateOne(
        { id },
        {
          $set: {
            plan: 'free',
            manualAccess: false,
            accessExpiresAt: null,
            accessExpiredAt: now,
            planSource: 'webhook',
            planUpdatedAt: now,
          },
        },
      )
      await tb_automationRules.updateMany({ userId: id, isActive: true }, { $set: { isActive: false } })
    },
  },
  subscriptions: {
    findLatestByUserId: async (userId) =>
      (await tb_subscriptions
        .findOne({ userId })
        .sort({ createdAt: -1 })
        .lean()) as unknown as CaktoSubscriptionRecord | null,
    updateById: async (id, patch) => {
      await tb_subscriptions.updateOne({ id }, { $set: patch })
    },
    create: async (input) => {
      await tb_subscriptions.create({
        ...input,
        status: input.status as SubscriptionStatus,
      })
    },
  },
  locks: {
    acquire: (key) => acquireUserLock(key),
  },
  email: {
    sendVerification: (input) =>
      sendEmailVerificationEmail(input.email, input.name, input.verificationUrl),
    timeoutMs: 4_000,
  },
  appLoginUrl: `${env.APP_URL.replace(/\/$/, '')}/login`,
  notify: notifyAdmin,
}

const defaultCore = new CaktoProcessorCore(defaultDeps)

export default class CaktoProcessor {
  private static readonly queue: string[] = []
  private static readonly pending = new Set<string>()
  private static readonly idleWaiters: Array<() => void> = []
  private static processing = false

  /** Enfileira para processamento assíncrono em background (FIFO, 1 por vez). */
  static enqueue(caktoEventId: string): void {
    if (!caktoEventId || this.pending.has(caktoEventId)) return
    this.pending.add(caktoEventId)
    this.queue.push(caktoEventId)
    void this.drain()
  }

  static enqueueMany(ids: string[]): void {
    for (const id of ids) this.enqueue(id)
  }

  static async whenIdle(): Promise<void> {
    if (!this.processing && this.queue.length === 0) return
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve))
  }

  /** Recoloca na fila eventos RECEIVED ainda pendentes (boot/manutenção). */
  static async sweep(limit = 100): Promise<number> {
    const ids = await CaktoEventRepository.listPendingIds(limit)
    this.enqueueMany(ids)
    return ids.length
  }

  /**
   * Processa síncronamente eventos RECEIVED pendentes — usado pelo endpoint
   * admin de serverless (onde o processo pode congelar após a resposta).
   */
  static async processPending(limit = 100): Promise<{ found: number; processed: number }> {
    const ids = await CaktoEventRepository.listPendingIds(limit)
    let processed = 0
    for (const id of ids) {
      const result = await this.processById(id)
      if (result.claimed) processed += 1
    }
    // Garante follow-ups enfileirados pela reconciliação terminem antes de responder.
    await this.whenIdle()
    return { found: ids.length, processed }
  }

  private static async drain(): Promise<void> {
    if (this.processing) return
    this.processing = true
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift()
        if (!id) continue
        try {
          await this.processById(id)
        } catch (error) {
          console.error(
            `[Cakto] falha no evento ${id}:`,
            error instanceof Error ? error.message : String(error),
          )
        } finally {
          this.pending.delete(id)
        }
      }
    } finally {
      this.processing = false
      while (this.idleWaiters.length > 0) this.idleWaiters.shift()?.()
    }
  }

  /**
   * Claim + processamento de UM evento. Se a ativação apontar eventos de ciclo
   * de vida pendentes (reconciliação), eles são reenfileirados e processados
   * (dentro do drain atual ou aguardados quando a chamada é externa).
   */
  static async processById(caktoEventId: string): Promise<CaktoProcessResult> {
    const result = await defaultCore.processById(caktoEventId)
    const followUps = (result.followUpIds ?? []).filter((id) => id && id !== caktoEventId)
    if (followUps.length > 0) {
      if (this.processing) {
        this.enqueueMany(followUps)
      } else {
        this.enqueueMany(followUps)
        await this.whenIdle()
      }
    }
    return result
  }
}
