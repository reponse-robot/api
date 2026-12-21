import type { Request, Response } from 'express'
import AuthService, { AccessError } from './authService.ts'
import { isEmail, sendData, sendError, str } from '../../helpers/http.ts'

function sendAccessError(res: Response, error: unknown, fallback: string): Response {
  if (error instanceof AccessError) {
    return sendError(res, error.status, error.message, { code: error.code, ...error.details })
  }
  const message = error instanceof Error && error.message ? error.message : fallback
  return sendError(res, 400, message)
}

export default class AuthController {
  static async register(_req: Request, res: Response): Promise<Response> {
    // Contas são criadas apenas pelo admin (POST /users) ou pelo webhook da Cakto.
    return sendError(
      res,
      403,
      'O cadastro público está desativado. As contas são criadas pelo administrador ou automaticamente após a contratação de um plano.',
      { code: 'REGISTRATION_DISABLED' },
    )
  }

  static async login(req: Request, res: Response): Promise<Response> {
    const email = str(req.body['email'])
    const password = str(req.body['password'])

    if (!isEmail(email) || !password) {
      return sendError(res, 400, 'Informe e-mail e senha.')
    }

    try {
      const result = await AuthService.login({ email, password })
      return sendData(res, result)
    } catch (error: unknown) {
      if (error instanceof AccessError) {
        return sendError(res, error.status, error.message, { code: error.code, ...error.details })
      }
      const message = error instanceof Error ? error.message : 'Não foi possível entrar.'
      return sendError(res, 401, message)
    }
  }

  static async verifyEmail(req: Request, res: Response): Promise<Response> {
    const token = str(req.body['token'])
    if (!token) return sendError(res, 400, 'O link de confirmação está incompleto.')

    try {
      const result = await AuthService.verifyEmail(token)
      return sendData(res, result)
    } catch (error: unknown) {
      return sendAccessError(res, error, 'Não foi possível confirmar seu e-mail.')
    }
  }

  static async resendVerification(req: Request, res: Response): Promise<Response> {
    const email = str(req.body['email'])
    if (!isEmail(email)) return sendError(res, 400, 'Informe um e-mail válido.')

    try {
      const result = await AuthService.resendVerification(email)
      return sendData(res, {
        message: 'Se houver uma conta pendente para este e-mail, enviaremos um novo link em instantes.',
        // Só em desenvolvimento, sem provedor configurado.
        verificationUrl: result.verificationUrl,
      })
    } catch {
      // Nunca revela detalhes internos nem se o e-mail existe.
      return sendData(res, {
        message: 'Se houver uma conta pendente para este e-mail, enviaremos um novo link em instantes.',
        verificationUrl: null,
      })
    }
  }

  static async forgotPassword(req: Request, res: Response): Promise<Response> {
    const email = str(req.body['email'])
    if (!isEmail(email)) return sendError(res, 400, 'Informe um e-mail válido.')

    try {
      const { resetUrl } = await AuthService.forgotPassword(email)
      return sendData(res, {
        message: 'Se o e-mail estiver cadastrado, enviaremos as instruções em instantes.',
        // Só é preenchido em desenvolvimento, quando não há SMTP configurado.
        resetUrl,
      })
    } catch {
      return sendData(res, {
        message: 'Se o e-mail estiver cadastrado, enviaremos as instruções em instantes.',
        resetUrl: null,
      })
    }
  }

  static async resetPassword(req: Request, res: Response): Promise<Response> {
    const token = str(req.body['token'])
    const password = str(req.body['password'])

    if (!token) return sendError(res, 400, 'Token ausente.')
    if (password.length < 8) return sendError(res, 400, 'A senha deve ter pelo menos 8 caracteres.')

    try {
      await AuthService.resetPassword(token, password)
      return sendData(res, { message: 'Senha redefinida com sucesso.' })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Link inválido ou expirado.'
      return sendError(res, 400, message)
    }
  }
}
