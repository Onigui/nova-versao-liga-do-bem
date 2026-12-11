/**
 * Proteções de autenticação compartilhadas por todas as instâncias da Vercel (ficam no banco):
 *  - limite de tentativas de login erradas (por e-mail e por IP), contra quem tenta adivinhar senha;
 *  - sessões encerradas: conta desativada ou senha trocada derruba os tokens antigos na hora.
 */
import { runAsSystem } from './tenant';

export const LOGIN_FAILS_PER_EMAIL = 5;
export const LOGIN_FAILS_PER_IP = 30;
export const LOGIN_WINDOW_MIN = 15;

let schemaReady: Promise<void> | null = null;

/** Tabela de tentativas e coluna "tokensValidAfter" em users (só altera o que falta; nunca trava o login). */
export function ensureAuthGuardSchema(db: any): Promise<void> {
  if (!schemaReady) {
    schemaReady = runAsSystem(async () => {
      await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS auth_attempts (
        id BIGSERIAL PRIMARY KEY,
        key TEXT NOT NULL,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS auth_attempts_key_idx ON auth_attempts (key, "createdAt")`);
      const col: any[] = await db.$queryRawUnsafe(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'tokensValidAfter' LIMIT 1`,
      );
      if (!col.length) {
        await db.$executeRawUnsafe(`SET lock_timeout = '3s'`).catch(() => null);
        await db.$executeRawUnsafe(`ALTER TABLE users ADD COLUMN IF NOT EXISTS "tokensValidAfter" TIMESTAMPTZ`);
      }
    }).catch((e: any) => {
      schemaReady = null;
      console.warn('⚠️ authGuard schema:', e?.message);
    });
  }
  return schemaReady;
}

export function clientIp(req: any): string {
  return String(req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || 'ip').split(',')[0].trim() || 'ip';
}

function keysFor(scope: string, email: string, ip: string) {
  return { emailKey: `${scope}:email:${String(email || '').trim().toLowerCase()}`, ipKey: `${scope}:ip:${ip}` };
}

/** true = bloqueado (muitas tentativas erradas na janela). Falha do banco não bloqueia ninguém. */
export async function loginBlocked(db: any, scope: string, email: string, ip: string): Promise<boolean> {
  const { emailKey, ipKey } = keysFor(scope, email, ip);
  try {
    await ensureAuthGuardSchema(db);
    const rows: any[] = await runAsSystem(() =>
      db.$queryRawUnsafe(
        `SELECT
           COUNT(*) FILTER (WHERE key = $1)::int AS by_email,
           COUNT(*) FILTER (WHERE key = $2)::int AS by_ip
         FROM auth_attempts
         WHERE key IN ($1, $2) AND "createdAt" > NOW() - ($3 || ' minutes')::interval`,
        emailKey, ipKey, String(LOGIN_WINDOW_MIN),
      ),
    );
    const r = rows[0] || {};
    return (r.by_email || 0) >= LOGIN_FAILS_PER_EMAIL || (r.by_ip || 0) >= LOGIN_FAILS_PER_IP;
  } catch (e: any) {
    console.warn('⚠️ loginBlocked:', e?.message);
    return false;
  }
}

export async function noteLoginFail(db: any, scope: string, email: string, ip: string): Promise<void> {
  const { emailKey, ipKey } = keysFor(scope, email, ip);
  try {
    await ensureAuthGuardSchema(db);
    await runAsSystem(() =>
      db.$executeRawUnsafe(`INSERT INTO auth_attempts (key) VALUES ($1), ($2)`, emailKey, ipKey),
    );
    if (Math.random() < 0.02) {
      await runAsSystem(() => db.$executeRawUnsafe(`DELETE FROM auth_attempts WHERE "createdAt" < NOW() - INTERVAL '1 day'`)).catch(() => null);
    }
  } catch (e: any) {
    console.warn('⚠️ noteLoginFail:', e?.message);
  }
}

/** Acertou a senha: zera as tentativas daquele e-mail (o IP continua contando). */
export async function clearLoginFails(db: any, scope: string, email: string): Promise<void> {
  const { emailKey } = keysFor(scope, email, '');
  try {
    await runAsSystem(() => db.$executeRawUnsafe(`DELETE FROM auth_attempts WHERE key = $1`, emailKey));
  } catch { /* sem efeito */ }
}

export const TOO_MANY_LOGINS = 'Muitas tentativas de login. Aguarde 15 minutos ou use "Esqueci minha senha".';

// ------------------------------------------------------------------ sessões encerradas

const sessionCache = new Map<string, { active: boolean; validAfterSec: number; at: number }>();
const SESSION_CACHE_MS = 30_000;

/** Encerra todas as sessões abertas do usuário (senha trocada, conta desativada ou excluída). */
export async function revokeUserSessions(db: any, userId: string): Promise<void> {
  sessionCache.delete(userId);
  try {
    await ensureAuthGuardSchema(db);
    await runAsSystem(() => db.$executeRawUnsafe(`UPDATE users SET "tokensValidAfter" = NOW() WHERE id = $1`, userId));
  } catch (e: any) {
    console.warn('⚠️ revokeUserSessions:', e?.message);
  }
}

export function forgetSession(userId: string) {
  sessionCache.delete(userId);
}

/**
 * O token ainda vale? Falso quando a conta foi desativada/excluída ou quando a senha foi trocada
 * depois de o token ser emitido. Erro de banco não derruba ninguém (falha aberta só aqui, porque
 * a assinatura do token já foi conferida antes).
 */
export async function sessionStillValid(db: any, userId: string, iatSec: number): Promise<boolean> {
  let hit = sessionCache.get(userId);
  if (!hit || Date.now() - hit.at > SESSION_CACHE_MS) {
    try {
      await ensureAuthGuardSchema(db);
      const rows: any[] = await runAsSystem(() =>
        db.$queryRawUnsafe(
          `SELECT "isActive", FLOOR(EXTRACT(EPOCH FROM "tokensValidAfter"))::bigint AS va FROM users WHERE id = $1`,
          userId,
        ),
      );
      const r = rows[0];
      hit = { active: !!r && r.isActive !== false, validAfterSec: r?.va ? Number(r.va) : 0, at: Date.now() };
      sessionCache.set(userId, hit);
    } catch (e: any) {
      console.warn('⚠️ sessionStillValid:', e?.message);
      return true;
    }
  }
  if (!hit.active) return false;
  if (hit.validAfterSec && Number(iatSec || 0) < hit.validAfterSec) return false;
  return true;
}
