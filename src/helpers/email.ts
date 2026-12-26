import nodemailer from 'nodemailer'
import { env, isProduction } from '../config/env.ts'

const BRAND = '#0d9488'
const BRAND_VIOLET = '#2563eb'
const BRAND_ORANGE = '#f59e0b'
const INK = '#0a1b2e'
const MUTED = '#5b7184'

function supportEmail(): string {
  return env.SUPPORT_EMAIL
}

function supportWhatsAppLink(): string {
  const url = env.SUPPORT_WHATSAPP_URL
  const label = `WhatsApp ${escapeHtml(env.SUPPORT_WHATSAPP)}`
  return `<a href="${escapeHtml(url)}" style="color:${BRAND};font-weight:700;text-decoration:underline">${label}</a>`
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function hasResend(): boolean {
  return env.EMAIL_PROVIDER === 'resend' && Boolean(env.RESEND_API_KEY)
}

function hasSmtp(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USERNAME && env.SMTP_PASSWORD)
}

export function isEmailConfigured(): boolean {
  return hasResend() || hasSmtp()
}

function getTransport() {
  if (!hasSmtp()) return null

  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    auth: { user: env.SMTP_USERNAME, pass: env.SMTP_PASSWORD },
  })
}

async function sendWithResend(to: string, subject: string, html: string): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, html }),
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`Resend respondeu ${response.status}: ${detail.slice(0, 200)}`)
  }
}

async function deliverHtml(
  to: string,
  subject: string,
  html: string,
  devHint?: string,
): Promise<{ delivered: boolean }> {
  if (hasResend()) {
    await sendWithResend(to, subject, html)
    return { delivered: true }
  }

  const transport = getTransport()

  if (!transport) {
    if (!isProduction && devHint) console.log(devHint)
    return { delivered: false }
  }

  await transport.sendMail({ from: env.SMTP_FROM, to, subject, html })
  return { delivered: true }
}

/** Moldura visual comum dos e-mails transacionais do DMGo. */
function brandedEmailHtml(bodyHtml: string): string {
  return `
  <div style="margin:0;padding:0;background:#f2f8fb;font-family:Inter,'Segoe UI',Helvetica,Arial,sans-serif">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f8fb;padding:32px 12px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #d6e8ef">
          <tr>
            <td style="background:linear-gradient(120deg,${BRAND_VIOLET} 0%,${BRAND} 58%,${BRAND_ORANGE} 100%);padding:24px 32px">
              <span style="color:#ffffff;font-size:22px;font-weight:800;letter-spacing:.3px">DMGo</span>
              <span style="color:rgba(255,255,255,.9);font-size:12px;display:block;margin-top:2px">Comentou, chegou na DM.</span>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;color:${INK};font-size:15px;line-height:24px">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:20px 32px;border-top:1px solid #e0eef4;color:${MUTED};font-size:12px;line-height:18px">
              DMGo · app.dmgo.com.br<br>Este é um e-mail automático — não é necessário responder.
            </td>
          </tr>
        </table>
      </td></tr>
    </table>
  </div>`
}

function actionButton(url: string, label: string): string {
  return `<a href="${escapeHtml(url)}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:10px">${label}</a>`
}

export function buildPasswordResetEmailHtml(name: string, url: string): string {
  return brandedEmailHtml(`
    <h1 style="font-size:22px;margin:0 0 12px">Redefinir sua senha</h1>
    <p style="margin:0 0 16px;color:#3f5568">
      Olá, ${escapeHtml(name)}. Recebemos um pedido para redefinir a senha da sua conta no DMGo.
      O link abaixo vale por 1 hora e só pode ser usado uma vez.
    </p>
    <p style="margin:28px 0 16px">${actionButton(url, 'Redefinir senha')}</p>
    <p style="margin:0;color:${MUTED};font-size:13px">
      Se você não fez esse pedido, ignore este e-mail — sua senha continua a mesma.
    </p>
    <p style="margin:16px 0 0;color:${MUTED};font-size:13px">
      Precisa de ajuda? Fale com a gente no ${supportWhatsAppLink()}.
    </p>
  `)
}

export function buildEmailVerificationEmailHtml(name: string, url: string): string {
  return brandedEmailHtml(`
    <h1 style="font-size:22px;margin:0 0 12px">Confirme seu e-mail</h1>
    <p style="margin:0 0 16px;color:#3f5568">
      Olá, ${escapeHtml(name)}. Falta pouco para ativar sua conta no DMGo e começar a
      transformar comentários em DMs. Clique no botão abaixo para confirmar seu e-mail.
      O link vale por 30 minutos e só pode ser usado uma vez.
    </p>
    <p style="margin:28px 0 16px">${actionButton(url, 'Confirmar e-mail')}</p>
    <p style="margin:0;color:${MUTED};font-size:13px">
      Se você não criou essa conta, ignore este e-mail — nada será ativado.
    </p>
    <p style="margin:16px 0 0;color:${MUTED};font-size:13px">
      Precisa de ajuda? Fale com a gente no ${supportWhatsAppLink()}.
    </p>
  `)
}

/**
 * E-mail de boas-vindas com os dados de acesso. Usado quando a conta é criada
 * automaticamente por uma compra (webhook): a pessoa precisa saber com qual
 * e-mail e senha entrar.
 */
export function buildAccessCredentialsEmailHtml(input: {
  name: string
  email: string
  password: string
  loginUrl: string
  planLabel: string
}): string {
  const name = escapeHtml(input.name)
  const email = escapeHtml(input.email)
  const password = escapeHtml(input.password)
  const loginUrl = escapeHtml(input.loginUrl)
  const planLabel = escapeHtml(input.planLabel)
  const settingsUrl = escapeHtml(input.loginUrl.replace(/\/login\/?$/, '/configuracoes'))

  return brandedEmailHtml(`
    <p style="margin:0 0 16px">Olá${name ? `, ${name}` : ''}!</p>
    <p style="margin:0 0 16px">
      Sua conta no <strong>DMGo ${planLabel}</strong> já está ativa e você pode começar
      a responder comentários no automático agora.
    </p>
    <p style="margin:0 0 16px">Use os dados abaixo para entrar:</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;background:#f2f8fb;border:1px solid #d6e8ef;border-radius:10px;width:100%">
      <tr>
        <td style="padding:16px">
          <p style="margin:0 0 8px"><strong>E-mail:</strong> ${email}</p>
          <p style="margin:0">
            <strong>Senha provisória:</strong>
            <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',monospace;font-size:15px;letter-spacing:1px">${password}</span>
          </p>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 16px;color:${BRAND};font-weight:700">
      Por segurança, faça a troca da senha em
      <a href="${settingsUrl}" style="color:${BRAND}">Configurações → Senha</a>.
    </p>
    <p style="margin:0 0 16px;color:${MUTED};font-size:13px">
      Perdeu ou esqueceu esta senha? Na tela de login use “Esqueci a senha” para receber um
      link de recuperação válido por 1 hora e de uso único.
    </p>
    <p style="margin:0 0 24px">
      <a href="${loginUrl}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:10px">
        Entrar no DMGo
      </a>
      <span style="display:block;margin-top:8px;color:${MUTED};font-size:12px">
        Acesse em app.dmgo.com.br
      </span>
    </p>
    <p style="margin:0;color:${MUTED};font-size:13px">
      Se você não reconhece esta compra, fale com a gente no ${supportWhatsAppLink()}.
    </p>
  `)
}

export function formatBrl(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(
    Number.isFinite(value) ? value : 0,
  )
}

function formatPlanDate(date: Date): string {
  return date.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
}

/** Aviso de vencimento do plano (Gift ou assinatura) enviado no dia do vencimento. */
export function buildPlanExpiryEmailHtml(input: {
  name: string
  planName: string
  expiresAt: Date
  expired: boolean
  isGift: boolean
  renewUrl: string
}): string {
  const plan = escapeHtml(input.planName)
  const date = escapeHtml(formatPlanDate(input.expiresAt))
  const kind = input.isGift ? 'Gift (cortesia)' : 'assinatura'
  const title = input.expired ? 'Seu plano venceu' : 'Seu plano vence hoje'
  const intro = input.expired
    ? `Olá, ${escapeHtml(input.name)}. Seu plano <strong>${plan}</strong> (${kind}) venceu em <strong>${date}</strong>.`
    : `Olá, ${escapeHtml(input.name)}. Seu plano <strong>${plan}</strong> (${kind}) vence <strong>hoje (${date})</strong>.`
  return brandedEmailHtml(`
    <h1 style="font-size:22px;margin:0 0 12px">${title}</h1>
    <p style="margin:0 0 16px;color:#3f5568;line-height:1.6">
      ${intro} Para continuar com o acesso ao DMGo, renove seu plano.
    </p>
    <p style="margin:0 0 16px;color:#3f5568;line-height:1.6">
      Sem um plano ativo, os recursos ficam bloqueados e as automações são desativadas.
      Depois de renovar, reative suas automações manualmente no painel.
    </p>
    <p style="margin:24px 0 16px">${actionButton(input.renewUrl, 'Renovar plano')}</p>
    <p style="margin:0;color:${MUTED};font-size:13px">
      Precisa de ajuda? Fale com a gente no ${supportWhatsAppLink()}.
    </p>
  `)
}

export async function sendPlanExpiryEmail(
  to: string,
  name: string,
  input: {
    planName: string
    expiresAt: Date
    expired: boolean
    isGift: boolean
    renewUrl: string
  },
): Promise<{ delivered: boolean }> {
  const subject = input.expired
    ? `Seu plano ${input.planName} venceu — DMGo`
    : `Seu plano ${input.planName} vence hoje — DMGo`
  return deliverHtml(
    to,
    subject,
    buildPlanExpiryEmailHtml({ ...input, name }),
    `[vencimento] ${to} -> ${input.renewUrl}`,
  )
}

export function buildWeeklySummaryEmailHtml(input: {
  name: string
  weekInteractions: number
  weekClicks: number
  quotaUsed: number
  quotaTotal: number
  quotaPercent: number
  topAutomation: { name: string; count: number } | null
  appUrl: string
}): string {
  const dashboardUrl = `${input.appUrl.replace(/\/$/, '')}/`
  const topLine = input.topAutomation
    ? `<p style="margin:0 0 12px;color:#3f5568">Sua automação que mais trabalhou foi <strong>${escapeHtml(input.topAutomation.name)}</strong>, com ${input.topAutomation.count} interação(ões).</p>`
    : ''
  return brandedEmailHtml(`
    <h1 style="font-size:20px;margin:0 0 12px">Sua semana no DMGo</h1>
    <p style="margin:0 0 16px">Olá, ${escapeHtml(input.name)}.</p>
    <p style="margin:0 0 12px;color:#3f5568">
      Nesta semana suas automações enviaram <strong>${input.weekInteractions} resposta(s)/DM(s)</strong>
      e seus links receberam <strong>${input.weekClicks} clique(s)</strong>.
    </p>
    ${topLine}
    <p style="margin:0 0 16px;color:#3f5568">
      Você já usou <strong>${input.quotaPercent.toFixed(0)}%</strong> da sua cota mensal
      (${input.quotaUsed} de ${input.quotaTotal} DMs).
    </p>
    <p style="margin:24px 0 16px">${actionButton(dashboardUrl, 'Abrir meu painel')}</p>
    <p style="margin:0;color:${MUTED};font-size:13px">
      Você recebe este resumo porque ativou o lembrete semanal nas configurações. Pode desligar quando quiser.
    </p>
  `)
}

export async function sendWeeklySummaryEmail(
  to: string,
  name: string,
  input: Omit<Parameters<typeof buildWeeklySummaryEmailHtml>[0], 'name'>,
): Promise<{ delivered: boolean }> {
  return deliverHtml(
    to,
    'Sua semana no DMGo',
    buildWeeklySummaryEmailHtml({ ...input, name }),
    `[resumo semanal] ${to}`,
  )
}

export async function sendPasswordResetEmail(
  to: string,
  name: string,
  resetUrl: string,
): Promise<{ delivered: boolean }> {
  return deliverHtml(
    to,
    'Redefinição de senha — DMGo',
    buildPasswordResetEmailHtml(name, resetUrl),
    `[recuperação de senha] ${to} -> ${resetUrl}`,
  )
}

export async function sendEmailVerificationEmail(
  to: string,
  name: string,
  verificationUrl: string,
): Promise<{ delivered: boolean }> {
  return deliverHtml(
    to,
    'Confirme seu e-mail — DMGo',
    buildEmailVerificationEmailHtml(name, verificationUrl),
    `[confirmação de e-mail] ${to} -> ${verificationUrl}`,
  )
}

function adminEventHtml(kind: string, fields: Array<[string, string]>): string {
  const rows = fields
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 12px;color:${MUTED};font-size:13px;border-bottom:1px solid #e0eef4">${escapeHtml(k)}</td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #e0eef4"><strong>${escapeHtml(v)}</strong></td></tr>`,
    )
    .join('')
  return brandedEmailHtml(`
    <h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(kind)}</h1>
    <p style="margin:0 0 16px;color:#3f5568">Notificação interna do sistema.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f8fb;border:1px solid #d6e8ef;border-radius:10px">${rows}</table>
  `)
}

export async function sendAdminEventEmail(
  kind: string,
  fields: Array<[string, string]>,
): Promise<{ delivered: boolean }> {
  const stamp = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  return deliverHtml(
    supportEmail(),
    `DMGo — ${kind}`,
    adminEventHtml(kind, [...fields, ['Quando', stamp]]),
    `[admin] ${kind}: e-mail não enviado (sem provedor configurado)`,
  )
}

/** Notificações internas para o e-mail do suporte/administração. Fire-and-forget. */
export function notifyAdmin(kind: string, fields: Array<[string, string]>): void {
  sendAdminEventEmail(kind, fields)
    .then((r) => {
      if (!r.delivered) console.log(`[admin] ${kind}: e-mail não entregue (sem provedor)`)
    })
    .catch((e: unknown) =>
      console.log(`[admin] ${kind}: falha ao enviar (${e instanceof Error ? e.message : String(e)})`),
    )
}

export async function sendAccessCredentialsEmail(
  to: string,
  name: string,
  password: string,
  loginUrl: string,
  planLabel: string,
): Promise<{ delivered: boolean }> {
  return deliverHtml(
    to,
    `Sua conta no DMGo — dados de acesso (${planLabel})`,
    buildAccessCredentialsEmailHtml({ name, email: to, password, loginUrl, planLabel }),
    `[dados de acesso] ${to} -> e-mail não enviado (sem provedor configurado)`,
  )
}
