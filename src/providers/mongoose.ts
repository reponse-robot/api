import mongoose from 'mongoose'
import { env } from '../config/env.ts'

function buildUri(): string {
  if (env.MONGO_URI) return env.MONGO_URI

  if (!env.MONGO_USER || !env.MONGO_PASSWORD || !env.MONGO_URL) {
    throw new Error(
      'MongoDB não configurado. Defina MONGO_URI (ex.: mongodb://localhost:27017/comentou) ' +
        'ou MONGO_USER, MONGO_PASSWORD e MONGO_URL.',
    )
  }

  return `mongodb+srv://${env.MONGO_USER}:${env.MONGO_PASSWORD}@${env.MONGO_URL}/${env.MONGO_ENVIRONMENT}?appName=Cluster0`
}

let connection: Promise<typeof mongoose> | null = null

export async function connectDB(): Promise<typeof mongoose> {
  if (!connection) {
    const connecting = mongoose.connect(buildUri())
    connection = connecting
    connecting
      .then(() => console.log('✅ MongoDB conectado'))
      .catch((error: unknown) => {
        connection = null
        const message = error instanceof Error ? error.message : String(error)
        console.error('❌ Falha ao conectar no MongoDB:', message)
      })
  }

  return connection
}

export { mongoose }
export default mongoose
