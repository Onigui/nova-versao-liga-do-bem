/**
 * "Resgatar" no app do associado = RESERVA COM PRAZO de uma unidade da promoção.
 *
 * Só existe para promoção com "total disponível" (estoque). Ao reservar, a unidade fica separada
 * para o associado até o prazo que a loja escolheu (1 h, 2 h, 4 h ou até o fim do dia). Se ele
 * passar no balcão dentro do prazo, a loja valida a carteirinha e a reserva vira uso. Se não
 * passar, a reserva cai sozinha e a unidade volta para o estoque.
 *
 * Contra abuso: uma reserva ativa por promoção; quem deixar 3 reservas vencerem em 30 dias fica
 * 7 dias sem poder reservar (ainda pode ir à loja sem reserva, se sobrar unidade livre).
 * As contas e travas ficam no servidor (mesmas travas dos limites de uso).
 */
import crypto from 'crypto';
import { isMembershipCurrentlyActive } from './membershipBilling';
import {
  PromoLimitError,
  eligibilityLabel,
  eligiblePlansOf,
  memberPlanPurchases,
  memberUsage,
  perMemberLimitOf,
  planEligible,
  totalLimitOf,
  totalUsage,
  activeReservationCounts,
  memberActiveReservations,
} from './promoLimits';
export { confirmReservations } from './promoLimits';
import { sendFcmToTokens } from './push';
import { saveInbox } from './inbox';

export const RESERVATION_WINDOWS: Record<string, { label: string; minutes: number | null }> = {
  '1h': { label: '1 hora', minutes: 60 },
  '2h': { label: '2 horas', minutes: 120 },
  '4h': { label: '4 horas', minutes: 240 },
  day: { label: 'até o fim do dia', minutes: null },
};
export const DEFAULT_RESERVATION_WINDOW = '2h';
export const NO_SHOW_LIMIT = 3;
export const NO_SHOW_DAYS = 30;
export const BLOCK_DAYS = 7;
export const REMIND_BEFORE_MIN = 30;

export const RESERVATION_SCHEMA_SQL = [
  `ALTER TABLE partner_discounts ADD COLUMN IF NOT EXISTS "reservationWindow" TEXT DEFAULT '${DEFAULT_RESERVATION_WINDOW}'`,
  `CREATE TABLE IF NOT EXISTS partner_discount_reservations (
     id TEXT PRIMARY KEY,
     "discountId" TEXT NOT NULL REFERENCES partner_discounts(id) ON DELETE CASCADE,
     "partnerId" TEXT NOT NULL,
     "userId" TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONFIRMED','EXPIRED','CANCELLED')),
     "expiresAt" TIMESTAMP(3) NOT NULL,
     "remindedAt" TIMESTAMP(3),
     "validationId" TEXT,
     "closedAt" TIMESTAMP(3),
     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS pdr_active_idx ON partner_discount_reservations("discountId", status, "expiresAt")`,
  `CREATE INDEX IF NOT EXISTS pdr_user_idx ON partner_discount_reservations("userId", status, "expiresAt")`,
];

export function normalizeReservationWindow(v: any, current?: any): string {
  if (v === undefined) return RESERVATION_WINDOWS[current] ? current : DEFAULT_RESERVATION_WINDOW;
  if (v === null || v === '') return DEFAULT_RESERVATION_WINDOW;
  const s = String(v);
  if (!RESERVATION_WINDOWS[s]) throw Object.assign(new Error('Prazo de reserva inválido'), { status: 400 });
  return s;
}

export const reservationWindowOf = (d: any) =>
  RESERVATION_WINDOWS[d?.reservationWindow] ? String(d.reservationWindow) : DEFAULT_RESERVATION_WINDOW;

/** Fim do prazo: agora + janela, ou 23:59:59 de hoje (Brasília); nunca depois do fim da promoção. */
export function reservationExpiry(windowKey: string, validUntil: any, now = Date.now()) {
  const w = RESERVATION_WINDOWS[windowKey] || RESERVATION_WINDOWS[DEFAULT_RESERVATION_WINDOW];
  let end: number;
  if (w.minutes == null) {
    const day = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    end = new Date(`${day}T23:59:59-03:00`).getTime();
  } else {
    end = now + w.minutes * 60000;
  }
  if (validUntil) end = Math.min(end, new Date(validUntil).getTime());
  return new Date(end);
}

/** Reservas vencidas viram EXPIRED (a unidade volta para o estoque). */
export async function expireStaleReservations(db: any) {
  return db.$executeRawUnsafe(
    `UPDATE partner_discount_reservations SET status = 'EXPIRED', "closedAt" = "expiresAt"
      WHERE status = 'ACTIVE' AND "expiresAt" <= NOW()`,
  );
}

/** Bloqueado por deixar reservas vencerem? Devolve até quando (ou null). */
export async function reservationBlockedUntil(db: any, userId: string, now = Date.now()): Promise<Date | null> {
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT "expiresAt" FROM partner_discount_reservations
      WHERE "userId" = $1 AND status = 'EXPIRED' AND "expiresAt" > NOW() - INTERVAL '${NO_SHOW_DAYS} days'
      ORDER BY "expiresAt" DESC LIMIT ${NO_SHOW_LIMIT}`,
    userId,
  );
  if (rows.length < NO_SHOW_LIMIT) return null;
  const until = new Date(new Date(rows[0].expiresAt).getTime() + BLOCK_DAYS * 86400000);
  return until.getTime() > now ? until : null;
}

async function memberIsActive(db: any, userId: string) {
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT status, "endDate" FROM memberships WHERE "userId" = $1 ORDER BY "endDate" DESC NULLS LAST LIMIT 1`,
    userId,
  );
  return !!rows[0] && isMembershipCurrentlyActive({ status: rows[0].status, endDate: rows[0].endDate });
}

const hhmm = (d: Date) => d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });

/** Associado aperta "Resgatar". Idempotente: se já tem reserva ativa, devolve a mesma. */
export async function reservePromo(db: any, userId: string, discountId: string) {
  await expireStaleReservations(db);
  return db.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `promo:${discountId}:${userId}`);
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `promo-total:${discountId}`);
    const rows: any[] = await tx.$queryRawUnsafe(
      `SELECT d.*, p.name AS "partnerName", p."isActive" AS "partnerActive"
         FROM partner_discounts d JOIN partners p ON p.id = d."partnerId" WHERE d.id = $1`,
      discountId,
    );
    const d = rows[0];
    const now = Date.now();
    const current =
      d &&
      d.isActive !== false &&
      d.partnerActive !== false &&
      !d.archivedAt &&
      (!d.validFrom || new Date(d.validFrom).getTime() <= now) &&
      (!d.validUntil || new Date(d.validUntil).getTime() >= now);
    if (!current) throw new PromoLimitError('Esta promoção não está valendo agora.', 'PROMO_INACTIVE', discountId);
    const total = totalLimitOf(d);
    if (total == null) {
      throw new PromoLimitError('Esta promoção não tem quantidade limitada: é só mostrar a carteirinha na loja.', 'NO_RESERVATION_NEEDED', d.id);
    }
    const mineNow = await memberActiveReservations(tx, userId, [d.id]);
    if (mineNow[d.id]) return { reservation: { id: mineNow[d.id].id, discountId: d.id, expiresAt: mineNow[d.id].expiresAt }, existing: true };

    if (!(await memberIsActive(tx, userId))) {
      throw new PromoLimitError('Sua carteirinha não está ativa. Renove para resgatar.', 'MEMBERSHIP_INACTIVE', d.id);
    }
    if (eligiblePlansOf(d) && !planEligible(d, await memberPlanPurchases(tx, userId))) {
      throw new PromoLimitError(`${eligibilityLabel(d)}. Assine o plano para resgatar.`, 'PLAN_REQUIRED', d.id);
    }
    const used = (await memberUsage(tx, userId, [d.id]))[d.id]?.used || 0;
    if (used >= perMemberLimitOf(d)) throw new PromoLimitError('Você já usou esta promoção.', 'MEMBER_LIMIT', d.id);
    const blocked = await reservationBlockedUntil(tx, userId);
    if (blocked) {
      throw new PromoLimitError(
        `Você deixou ${NO_SHOW_LIMIT} reservas vencerem nos últimos ${NO_SHOW_DAYS} dias. Pode reservar de novo a partir de ${blocked.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}. Até lá, dá para ir à loja sem reserva, se tiver unidade livre.`,
        'RESERVATION_BLOCKED',
        d.id,
      );
    }
    const usedTotal = (await totalUsage(tx, [d.id]))[d.id] || 0;
    const reserved = (await activeReservationCounts(tx, [d.id]))[d.id] || 0;
    if (usedTotal + reserved >= total) {
      throw new PromoLimitError(
        usedTotal >= total ? `"${d.name}" esgotou.` : `As unidades de "${d.name}" que sobraram estão reservadas. Tente mais tarde: reservas não usadas voltam para o estoque.`,
        'SOLD_OUT',
        d.id,
      );
    }
    const expiresAt = reservationExpiry(reservationWindowOf(d), d.validUntil);
    if (expiresAt.getTime() - Date.now() < 5 * 60000) {
      throw new PromoLimitError('A promoção termina em poucos minutos: vá direto à loja.', 'PROMO_ENDING', d.id);
    }
    const id = crypto.randomUUID();
    await tx.$executeRawUnsafe(
      `INSERT INTO partner_discount_reservations (id, "discountId", "partnerId", "userId", "expiresAt") VALUES ($1, $2, $3, $4, $5)`,
      id,
      d.id,
      d.partnerId,
      userId,
      expiresAt,
    );
    return { reservation: { id, discountId: d.id, expiresAt }, existing: false };
  });
}

export async function cancelReservation(db: any, userId: string, discountId: string) {
  return db.$executeRawUnsafe(
    `UPDATE partner_discount_reservations SET status = 'CANCELLED', "closedAt" = NOW()
      WHERE "userId" = $1 AND "discountId" = $2 AND status = 'ACTIVE'`,
    userId,
    discountId,
  );
}

/** Reservas ativas da loja (App Parceiros: "quem está a caminho"). */
export async function partnerActiveReservations(db: any, partnerId: string) {
  await expireStaleReservations(db);
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT r.id, r."discountId", r."expiresAt", r."createdAt", d.name AS "promoName", u.name AS "memberName"
       FROM partner_discount_reservations r
       JOIN partner_discounts d ON d.id = r."discountId"
       LEFT JOIN users u ON u.id = r."userId"
      WHERE r."partnerId" = $1 AND r.status = 'ACTIVE' AND r."expiresAt" > NOW()
      ORDER BY r."expiresAt" ASC LIMIT 200`,
    partnerId,
  );
  return rows.map((r) => ({
    id: r.id,
    discountId: r.discountId,
    promoName: r.promoName,
    // só o primeiro nome + inicial (a loja confere a carteirinha no balcão)
    memberName: (() => {
      const p = String(r.memberName || 'Associado').trim().split(/\s+/);
      return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0];
    })(),
    expiresAt: r.expiresAt,
    createdAt: r.createdAt,
  }));
}

/** Agendador (a cada 10 min): vence reservas e avisa quem está perto do fim do prazo. */
export async function runReservationCron(db: any) {
  const expired = await expireStaleReservations(db);
  const due: any[] = await db.$queryRawUnsafe(
    `SELECT r.id, r."userId", r."expiresAt", d.name AS "promoName", p.name AS "partnerName", p.id AS "partnerId"
       FROM partner_discount_reservations r
       JOIN partner_discounts d ON d.id = r."discountId"
       JOIN partners p ON p.id = r."partnerId"
      WHERE r.status = 'ACTIVE' AND r."remindedAt" IS NULL
        AND r."expiresAt" > NOW() AND r."expiresAt" <= NOW() + INTERVAL '${REMIND_BEFORE_MIN + 10} minutes'
        AND r."expiresAt" - r."createdAt" >= INTERVAL '50 minutes'
      LIMIT 500`,
  );
  let reminded = 0;
  for (const r of due) {
    const title = 'Sua reserva está acabando';
    const message = `"${r.promoName}" em ${r.partnerName} fica reservado até ${hhmm(new Date(r.expiresAt))}. Depois disso a unidade volta para o estoque.`;
    const data = { type: 'PROMO_RESERVATION', screen: 'Parceiros', partnerId: String(r.partnerId) };
    try {
      await saveInbox(db, [r.userId], title, message, data, 'member');
      const tokens: any[] = await db.$queryRawUnsafe(
        `SELECT DISTINCT token FROM device_tokens WHERE "userId" = $1 AND "isActive" = true AND platform <> 'android-partner'`,
        r.userId,
      );
      if (tokens.length) await sendFcmToTokens(tokens.map((t) => t.token), { title, body: message, data });
    } catch (e: any) {
      console.warn('⚠️ Aviso de reserva:', e?.message);
    }
    await db.$executeRawUnsafe(`UPDATE partner_discount_reservations SET "remindedAt" = NOW() WHERE id = $1`, r.id);
    reminded++;
  }
  return { expired, reminded };
}
