import { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../config/env';
import { logger } from './logger';

/**
 * Errores de una conexión que murió en el pool (Neon suspendido, reinicio del
 * pooler, red). La consulta NO llegó a ejecutarse o la transacción se deshizo,
 * así que repetirla es seguro. Sin esto, la primera venta tras un corte
 * respondía 500 y el vendedor tenía que volver a facturar.
 */
// Sin P2024 (pool lleno): reintentar ahí solo empeora la saturación.
const RETRYABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017']);
const RETRYABLE_MSG = /server has closed the connection|connection (reset|closed|terminated)|ECONNRESET|Can't reach database server/i;
/**
 * Tamaño del pool. Por defecto Prisma usa 2×CPU+1, y en Render (o un PC de 16
 * núcleos) eso son decenas de conexiones que pueden morir todas a la vez. Para un
 * café basta un pool pequeño, que además es lo recomendado con el pooler de Neon.
 * Se respeta si DATABASE_URL ya trae connection_limit, o se ajusta con DB_POOL_SIZE.
 */
function withPoolSize(url: string): { url: string; size: number } {
  const u = new URL(url);
  const fromUrl = Number(u.searchParams.get('connection_limit'));
  if (fromUrl > 0) return { url, size: fromUrl };
  const size = Number(process.env.DB_POOL_SIZE) > 0 ? Number(process.env.DB_POOL_SIZE) : 5;
  u.searchParams.set('connection_limit', String(size));
  return { url: u.toString(), size };
}
const pool = withPoolSize(env.DATABASE_URL);

// Cada intento fallido descarta una conexión muerta: con el pool entero caído se
// necesitan tantos intentos como conexiones, más un margen.
const MAX_ATTEMPTS = pool.size + 3;

export function isRetryableDbError(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    return RETRYABLE_CODES.has(e.code) || RETRYABLE_MSG.test(e.message);
  }
  if (e instanceof Prisma.PrismaClientInitializationError || e instanceof Prisma.PrismaClientUnknownRequestError) {
    return RETRYABLE_MSG.test(e.message);
  }
  return false;
}

/**
 * Prisma 6 NO descarta la conexión muerta cuando falla un findUnique: se queda
 * fallando para siempre (login, refresh y cobros usan findUnique). Una consulta
 * SQL directa sí la descarta. Se lanzan tantas como conexiones tiene el pool A LA
 * VEZ para que el pool entregue cada una y saque las muertas. Una sola ronda en
 * curso aunque fallen muchas peticiones al tiempo.
 */
let probing: Promise<void> | null = null;
export function probePool(): Promise<void> {
  probing ??= Promise.all(
    Array.from({ length: pool.size }, () => base.$queryRawUnsafe('SELECT 1').catch(() => undefined)),
  )
    .then(() => undefined)
    .finally(() => {
      probing = null;
    });
  return probing;
}

export async function withDbRetry<T>(fn: () => Promise<T>, label = 'db'): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS || !isRetryableDbError(e)) throw e;
      logger.warn({ attempt, label, code: (e as { code?: string }).code }, 'Conexión a la BD caída: reintentando');
      await probePool();
      await new Promise((r) => setTimeout(r, Math.min(50 * attempt, 400)));
    }
  }
}

const base = new PrismaClient({
  datasourceUrl: pool.url,
  log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
});

// Solo las LECTURAS se reintentan solas. Una escritura (o una transacción) puede
// haberse confirmado justo antes de que muriera la conexión: repetirla la aplicaría
// dos veces (anulación, inventario, cierre...). Para esas solo se limpia el pool y se
// devuelve el error; las que sí son seguras de repetir (cobro con clientRequestId,
// refresh de sesión) usan withDbRetry explícitamente.
const READ_OPS = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany',
  'count', 'aggregate', 'groupBy', 'queryRaw',
]);

export const prisma = base.$extends({
  query: {
    async $allOperations({ args, query, operation, model }) {
      if (READ_OPS.has(operation)) return withDbRetry(() => query(args), `${model ?? ''}.${operation}`);
      try {
        return await query(args);
      } catch (e) {
        if (isRetryableDbError(e)) await probePool();
        throw e;
      }
    },
  },
}) as unknown as PrismaClient;

export type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Lote de lecturas en una sola transacción (p. ej. página + total) con reintento.
 * Recibe una función porque las consultas deben crearse de nuevo en cada intento.
 */
export function batchRead<T extends readonly Prisma.PrismaPromise<unknown>[]>(
  build: () => [...T],
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  return withDbRetry(
    () => prisma.$transaction(build()) as Promise<{ [K in keyof T]: Awaited<T[K]> }>,
    'batchRead',
  );
}
