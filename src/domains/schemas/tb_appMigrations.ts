import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'

export interface IAppMigration {
  key: string
  appliedAt: Date
}

/** Controle idempotente de migrações/seedings únicos do app (ex.: mapeamentos Cakto padrão). */
const tb_appMigrations = mongoose.model<IAppMigration>(
  'tb_appMigrations',
  new Schema(
    {
      key: { type: String, required: true, unique: true },
      appliedAt: { type: Date, required: true, default: Date.now },
    },
    { versionKey: false },
  ),
  'tb_appMigrations',
)

export default tb_appMigrations
