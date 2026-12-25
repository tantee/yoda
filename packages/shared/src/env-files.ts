/** A .env file's name: `.env`, `.env.local`, `.env.production`, … (any case). */
const ENV_NAME = /^\.env(\.[^/]+)?$/i
/** The templates a repository keeps beside it, read as they are. */
const ENV_TEMPLATE = /^\.env\.(example|sample)$/i

/** A .env file whose values an AI never reads (not `.env.example` / `.env.sample`). */
export const isEnvFileName = (name: string): boolean => ENV_NAME.test(name) && !ENV_TEMPLATE.test(name)
/** `.env.example` / `.env.sample`. */
export const isEnvTemplateName = (name: string): boolean => ENV_TEMPLATE.test(name)
