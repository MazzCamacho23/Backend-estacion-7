import bcrypt from 'bcryptjs';
import type { Prisma, User } from '@prisma/client';
import { env } from '../../config/env';
import { AppError, unauthorized } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { prisma, withDbRetry } from '../../lib/prisma';
import { generateRefreshToken, hashToken, signAccessToken } from '../../lib/tokens';

export const BCRYPT_ROUNDS = 12;

// Hash ficticio para que un email inexistente tarde lo mismo que uno real
// (evita adivinar qué correos están registrados midiendo el tiempo).
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', BCRYPT_ROUNDS);

export function publicUser(u: User) {
  return { id: u.id, name: u.name, email: u.email, role: u.role, isActive: u.isActive, createdAt: u.createdAt };
}

type Db = Prisma.TransactionClient | typeof prisma;

/** Crea un refresh token. Sin familyId = inicio de sesión nuevo (familia nueva). */
async function createRefreshToken(db: Db, userId: string, familyId?: string) {
  const { token, hash } = generateRefreshToken();
  const row = await db.refreshToken.create({
    data: {
      userId,
      tokenHash: hash,
      expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
      ...(familyId ? { familyId } : {}),
    },
  });
  return { token, row };
}

function sessionResponse(user: User, refreshToken: string) {
  return {
    accessToken: signAccessToken({ id: user.id, name: user.name, role: user.role }),
    accessTokenExpiresIn: env.JWT_ACCESS_TTL_SECONDS,
    refreshToken,
    user: publicUser(user),
  };
}

async function issueSession(user: User) {
  // Reintentar es inofensivo: a lo sumo queda un token de más que nadie tiene.
  const { token } = await withDbRetry(() => createRefreshToken(prisma, user.id), 'login');
  return sessionResponse(user, token);
}

export async function login(email: string, password: string) {
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) throw unauthorized('Correo o contraseña incorrectos', 'INVALID_CREDENTIALS');
  if (!user.isActive) throw new AppError(403, 'USER_DISABLED', 'Tu usuario está deshabilitado');
  return issueSession(user);
}

/** Máximo de saltos al seguir la cadena de reemplazos (protege de bucles). */
const MAX_CHAIN = 20;

/**
 * La recuperación por "respuesta perdida" solo vale poco después de la rotación: el
 * celular reintenta enseguida. Pasado este tiempo, un token viejo con reemplazo sin
 * usar se trata como robo (si no, un token filtrado serviría indefinidamente).
 */
// Debe superar la vida del access token: el celular puede quedarse con el token
// "perdedor" de una carrera y usarlo recién cuando ese access token vence.
const RECOVERY_WINDOW_MS = Math.max(60 * 60 * 1000, env.JWT_ACCESS_TTL_SECONDS * 2 * 1000);

/**
 * Rotación: cada refresh invalida el token usado y entrega uno nuevo.
 *
 * Tolerancia a carreras y respuestas perdidas (causa de "se sale solo"):
 * si llega un token ya rotado pero su reemplazo NUNCA se usó, el celular no
 * alcanzó a recibir (o guardar) la respuesta anterior, o mandó dos refresh a la
 * vez. No es robo: se descarta ese reemplazo sin usar y se entrega uno nuevo.
 *
 * Solo es robo si el reemplazo YA se usó (alguien más tiene la cadena): entonces
 * se revoca esa familia (ese celular), no las sesiones de los otros dispositivos.
 */
export async function refresh(refreshToken: string) {
  // Repetir es seguro: si el primer intento sí rotó el token, el reintento ve su
  // reemplazo sin usar y entrega otro (misma lógica de "respuesta perdida").
  const result = await withDbRetry(() => prisma.$transaction(async (tx) => {
    const stored = await tx.refreshToken.findUnique({
      where: { tokenHash: hashToken(refreshToken) },
      include: { user: true },
    });
    if (!stored) throw unauthorized('Sesión inválida', 'INVALID_REFRESH_TOKEN');
    if (stored.expiresAt < new Date()) throw unauthorized('Sesión expirada', 'REFRESH_TOKEN_EXPIRED');
    if (!stored.user.isActive) throw new AppError(403, 'USER_DISABLED', 'Tu usuario está deshabilitado');

    // Caso normal. El UPDATE condicional bloquea la fila: si llegan dos refresh
    // con el mismo token a la vez, el segundo espera y luego ve revokedAt != null.
    const now = new Date();
    const claimed = await tx.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: now },
    });
    if (claimed.count === 1) {
      const { token, row } = await createRefreshToken(tx, stored.userId, stored.familyId);
      await tx.refreshToken.update({ where: { id: stored.id }, data: { replacedById: row.id } });
      return sessionResponse(stored.user, token);
    }

    // Token ya usado: buscar el último eslabón de su cadena.
    let current = await tx.refreshToken.findUniqueOrThrow({ where: { id: stored.id } });
    if (!current.replacedById) {
      // Revocado por logout (o por detección de robo): sesión terminada de verdad.
      throw unauthorized('Sesión inválida', 'INVALID_REFRESH_TOKEN');
    }
    for (let i = 0; i < MAX_CHAIN && current.replacedById; i++) {
      let next = await tx.refreshToken.findUnique({ where: { id: current.replacedById } });
      if (!next) break;
      if (next.revokedAt === null) {
        if (now.getTime() - next.createdAt.getTime() > RECOVERY_WINDOW_MS) break;
        // Reemplazo nunca usado -> respuesta perdida / carrera. Se reemplaza por uno nuevo.
        const superseded = await tx.refreshToken.updateMany({
          where: { id: next.id, revokedAt: null },
          data: { revokedAt: now },
        });
        if (superseded.count === 0) {
          // Otro refresh simultáneo lo tocó justo ahora: releerlo y decidir de nuevo.
          next = await tx.refreshToken.findUniqueOrThrow({ where: { id: next.id } });
        } else {
          const { token, row } = await createRefreshToken(tx, stored.userId, stored.familyId);
          await tx.refreshToken.update({ where: { id: next.id }, data: { replacedById: row.id, superseded: true } });
          logger.info({ userId: stored.userId }, 'Refresh repetido (carrera o respuesta perdida): se reemitió la sesión');
          return sessionResponse(stored.user, token);
        }
      }
      // Solo se avanza por eslabones que el celular nunca usó. Si este se usó, es robo.
      if (!next.superseded) break;
      current = next;
    }

    // El reemplazo ya se usó: alguien más tiene esta sesión. Se cierra SOLO esta familia.
    logger.warn({ userId: stored.userId, familyId: stored.familyId }, 'Reutilización de refresh token detectada');
    await tx.refreshToken.updateMany({
      where: { familyId: stored.familyId, revokedAt: null },
      data: { revokedAt: now },
    });
    // No se lanza aquí: un throw dentro de la transacción desharía la revocación.
    return null;
  }), 'refresh');
  if (!result) throw unauthorized('Sesión inválida', 'INVALID_REFRESH_TOKEN');
  return result;
}

export async function logout(refreshToken: string) {
  await prisma.refreshToken.updateMany({
    where: { tokenHash: hashToken(refreshToken), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function me(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw unauthorized();
  // El access token es válido 15 min aunque el usuario se desactive; /me es el
  // punto donde la app valida la sesión al abrir, así que aquí se corta.
  if (!user.isActive) throw new AppError(403, 'USER_DISABLED', 'Tu usuario está deshabilitado');
  return publicUser(user);
}
