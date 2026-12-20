import type { RequestAuth } from './auth.ts'

declare global {
  namespace Express {
    interface Request {
      auth?: RequestAuth
      /** Corpo bruto da requisição, usado para validar assinaturas (ex.: Meta). */
      rawBody?: Buffer
    }
  }
}

export {}
