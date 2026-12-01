/**
 * Limite de uso das promoções dos parceiros.
 *
 * Cada promoção diz quantas vezes CADA associado pode aproveitar ("perMemberLimit", padrão 1)
 * e, opcionalmente, quantas existem no total ("totalLimit", ex.: "os 50 primeiros ganham o brinde").
 * Cada uso registrado no balcão vira uma linha em partner_discount_uses (com a quantidade).
 *
 * A conta é feita no servidor, dentro de uma transação com trava por associado+promoção:
 * mesmo que o app do parceiro esteja desatualizado, ou dois caixas registrem ao mesmo tempo,
 * ninguém passa do limite.
 */
import crypto from 'crypto';
import { planMonthsFromCode } from './membershipPlans';

export const DEFAULT_PER_MEMBER_LIMIT = 1;
export const MAX_PER_MEMBER_LIMIT = 99;
export const MAX_TOTAL_LIMIT = 100000;

export const PROMO_LIMIT_SCHEMA_SQL = [
  `ALTER TABLE partner_discounts ADD COLUMN IF NOT EXISTS "perMemberLimit" INTEGER DEFAULT ${DEFAULT_PER_MEMBER_LIMIT}`,
  `ALTER TABLE partner_discounts ADD COLUMN IF NOT EXISTS "totalLimit" INTEGER`,
  `CREATE TABLE IF NOT EXISTS partner_discount_uses (
     id TEXT PRIMARY KEY,
     "discountId" TEXT NOT NULL REFERENCES partner_discounts(id) ON DELETE CASCADE,
     "partnerId" TEXT NOT NULL,
     "userId" TEXT NOT NULL,
     "validationId" TEXT,
     quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
     "registeredById" TEXT,
     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS partner_discount_uses_member_idx ON partner_discount_uses("discountId", "userId")`,
  `CREATE INDEX IF NOT EXISTS partner_discount_uses_validation_idx ON partner_discount_uses("validationId")`,
  // Exclusiva por plano: só quem assinou estes planos (meses: 1, 3, 6, 12…); null = todos os associados.
  `ALTER TABLE partner_discounts ADD COLUMN IF NOT EXISTS "eligiblePlanMonths" INTEGER[]`,
  // …e, opcionalmente, só quem assinou esse plano nos últimos N dias (null = qualquer data, enquanto o plano vale)
  `ALTER TABLE partner_discounts ADD COLUMN IF NOT EXISTS "planWithinDays" INTEGER`,
];

export class PromoLimitError extends Error {
  status = 409;
  constructor(message: string, public code: string, public discountId?: string) {
    super(message);
  }
}

/** null/undefined/'' → padrão (1). 0 ou "sem limite" não existe por associado: o pedido das ONGs é limitar sempre. */
export function normalizePerMemberLimit(v: any, current?: any): number {
  if (v === undefined) return current != null ? Number(current) : DEFAULT_PER_MEMBER_LIMIT;
  if (v === null || v === '') return DEFAULT_PER_MEMBER_LIMIT;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PER_MEMBER_LIMIT) {
    throw Object.assign(new Error(`Limite por associado deve ser de 1 a ${MAX_PER_MEMBER_LIMIT}`), { status: 400 });
  }
  return n;
}

/** null/'' → sem limite total. */
export function normalizeTotalLimit(v: any, current?: any): number | null {
  if (v === undefined) return current != null ? Number(current) : null;
  if (v === null || v === '' || v === 0 || v === '0') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TOTAL_LIMIT) {
    throw Object.assign(new Error('Quantidade total inválida'), { status: 400 });
  }
  return n;
}

export const perMemberLimitOf = (d: any) => {
  const n = Number(d?.perMemberLimit);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_PER_MEMBER_LIMIT;
};
export const totalLimitOf = (d: any) => {
  const n = Number(d?.totalLimit);
  return Number.isInteger(n) && n >= 1 ? n : null;
};

/** Texto curto para o cartão da promoção: "1 por associado", "Até 2 por associado · 50 no total". */
export function limitLabel(d: any): string {
  const per = perMemberLimitOf(d);
  const total = totalLimitOf(d);
  const a = per === 1 ? '1 por associado' : `Até ${per} por associado`;
  return total ? `${a} · ${total} no total` : a;
}

type Usage = { used: number; lastUsedAt: Date | null };

/** Quanto este associado já usou de cada promoção (ignorando, se quiser, um atendimento que está sendo editado). */
export async function memberUsage(db: any, userId: string, discountIds: string[], exceptValidationId?: string | null) {
  const out: Record<string, Usage> = {};
  if (!userId || !discountIds.length) return out;
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT "discountId", COALESCE(SUM(quantity), 0)::int AS used, MAX("createdAt") AS "lastUsedAt"
       FROM partner_discount_uses
      WHERE "userId" = $1 AND "discountId" = ANY($2::text[])
        AND ($3::text IS NULL OR "validationId" IS DISTINCT FROM $3)
      GROUP BY "discountId"`,
    userId,
    discountIds,
    exceptValidationId || null,
  );
  for (const r of rows) out[r.discountId] = { used: Number(r.used) || 0, lastUsedAt: r.lastUsedAt || null };
  return out;
}

/** Usos totais de cada promoção (para "quantidade total disponível"). */
export async function totalUsage(db: any, discountIds: string[], exceptValidationId?: string | null) {
  const out: Record<string, number> = {};
  if (!discountIds.length) return out;
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT "discountId", COALESCE(SUM(quantity), 0)::int AS used
       FROM partner_discount_uses
      WHERE "discountId" = ANY($1::text[])
        AND ($2::text IS NULL OR "validationId" IS DISTINCT FROM $2)
      GROUP BY "discountId"`,
    discountIds,
    exceptValidationId || null,
  );
  for (const r of rows) out[r.discountId] = Number(r.used) || 0;
  return out;
}

/**
 * Acrescenta a cada promoção (já formatada) o que vale para ESTE associado:
 * remainingForMember, usedByMember, lastUsedAt, remainingTotal, available e o motivo quando não pode.
 * Sem userId devolve só os limites (vitrine pública).
 */
export async function annotateWithUsage<T extends { id: string; perMemberLimit?: number; totalLimit?: number | null }>(
  db: any,
  discounts: T[],
  userId?: string | null,
) {
  const ids = discounts.map((d) => d.id);
  const withTotal = discounts.filter((d) => totalLimitOf(d) != null).map((d) => d.id);
  const needsPlan = !!userId && discounts.some((d) => eligiblePlansOf(d));
  const [mine, totals, purchases, reservedAll, myRes] = await Promise.all([
    userId ? memberUsage(db, userId, ids) : Promise.resolve({} as Record<string, Usage>),
    totalUsage(db, withTotal),
    needsPlan ? memberPlanPurchases(db, userId!) : Promise.resolve([] as PlanPurchase[]),
    activeReservationCounts(db, withTotal).catch(() => ({} as Record<string, number>)),
    userId ? memberActiveReservations(db, userId, withTotal).catch(() => ({} as Record<string, any>)) : Promise.resolve({} as Record<string, any>),
  ]);
  return discounts.map((d) => {
    const per = perMemberLimitOf(d);
    const total = totalLimitOf(d);
    const used = mine[d.id]?.used || 0;
    const reservedCount = total != null ? reservedAll[d.id] || 0 : 0;
    const mineReserved = myRes[d.id] || null;
    // Unidades livres = total − usadas − reservadas (a reserva de quem está olhando é dele: não esgota para ele)
    const remainingTotal = total != null ? Math.max(0, total - (totals[d.id] || 0) - reservedCount) : null;
    const remainingForMember = Math.max(0, per - used);
    const soldOut = remainingTotal === 0 && !mineReserved;
    const exhausted = !!userId && remainingForMember === 0;
    const notEligible = !!userId && !planEligible(d, purchases);
    return {
      ...d,
      perMemberLimit: per,
      totalLimit: total,
      limitLabel: limitLabel(d),
      eligiblePlanMonths: eligiblePlansOf(d),
      planWithinDays: Number((d as any).planWithinDays) > 0 ? Number((d as any).planWithinDays) : null,
      eligibilityLabel: eligibilityLabel(d),
      remainingTotal,
      reservedCount,
      soldOut,
      ...(userId
        ? {
            usedByMember: used,
            remainingForMember: soldOut || notEligible ? 0 : remainingForMember,
            lastUsedAt: mine[d.id]?.lastUsedAt || null,
            eligible: !notEligible,
            available: !soldOut && !exhausted && !notEligible,
            unavailableReason: soldOut ? 'SOLD_OUT' : notEligible ? 'PLAN_REQUIRED' : exhausted ? 'MEMBER_LIMIT' : null,
            // "Resgatar" = reservar uma unidade (só promoção com estoque)
            myReservation: mineReserved ? { id: mineReserved.id, expiresAt: mineReserved.expiresAt } : null,
            canReserve: total != null && !mineReserved && !soldOut && !exhausted && !notEligible,
          }
        : {}),
    };
  });
}

export type UseItem = { discountId: string; quantity: number };

/** Junta itens repetidos e valida quantidades. Aceita o formato antigo (discountId único). */
export function normalizeUseItems(body: any): UseItem[] {
  const raw: any[] = Array.isArray(body?.items)
    ? body.items
    : Array.isArray(body?.discountIds)
      ? body.discountIds.map((id: any) => ({ discountId: id, quantity: 1 }))
      : body?.discountId
        ? [{ discountId: body.discountId, quantity: body.quantity ?? 1 }]
        : [];
  const merged = new Map<string, number>();
  for (const it of raw) {
    const id = String(it?.discountId || '').trim();
    if (!id) continue;
    const q = it?.quantity == null || it.quantity === '' ? 1 : Number(it.quantity);
    if (!Number.isInteger(q) || q < 1 || q > MAX_PER_MEMBER_LIMIT) {
      throw Object.assign(new Error('Quantidade inválida'), { status: 400 });
    }
    merged.set(id, (merged.get(id) || 0) + q);
  }
  if (merged.size > 20) throw Object.assign(new Error('Promoções demais em um atendimento'), { status: 400 });
  return [...merged.entries()].map(([discountId, quantity]) => ({ discountId, quantity }));
}

/**
 * Grava os usos de um atendimento, substituindo o que já tinha sido registrado nele
 * (o parceiro pode corrigir dentro da janela de edição). Lança PromoLimitError se passar do limite.
 */
export async function registerUses(
  db: any,
  opts: { validationId: string; partnerId: string; userId: string; registeredById?: string | null; items: UseItem[] },
) {
  const { validationId, partnerId, userId, items } = opts;
  return db.$transaction(async (tx: any) => {
    // Trava por associado+promoção (e por promoção, se tiver total): dois caixas não furam o limite.
    // Ordem fixa evita impasse entre transações.
    const ids = [...new Set(items.map((i) => i.discountId))].sort();
    for (const id of ids) {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `promo:${id}:${userId}`);
    }

    const discounts: any[] = ids.length
      ? await tx.$queryRawUnsafe(
          `SELECT id, name, "perMemberLimit", "totalLimit", "isActive", "validFrom", "validUntil", "archivedAt",
                  "eligiblePlanMonths", "planWithinDays"
             FROM partner_discounts WHERE id = ANY($1::text[]) AND "partnerId" = $2`,
          ids,
          partnerId,
        )
      : [];
    const byId = new Map(discounts.map((d) => [d.id, d]));
    for (const it of items) {
      if (!byId.has(it.discountId)) throw new PromoLimitError('Promoção inválida', 'INVALID_PROMO', it.discountId);
    }
    const withTotal = discounts.filter((d) => totalLimitOf(d) != null);
    for (const d of withTotal.map((x) => x.id).sort()) {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `promo-total:${d}`);
    }

    const mine = await memberUsage(tx, userId, ids, validationId);
    const purchases = discounts.some((d) => eligiblePlansOf(d)) ? await memberPlanPurchases(tx, userId) : [];
    const totals = await totalUsage(tx, withTotal.map((d) => d.id), validationId);
    // unidades reservadas por OUTROS associados não podem ser entregues a este
    const othersReserved = await activeReservationCounts(tx, withTotal.map((d) => d.id), userId).catch(() => ({} as Record<string, number>));
    const now = Date.now();
    for (const it of items) {
      const d = byId.get(it.discountId);
      const active =
        d.isActive !== false &&
        !d.archivedAt &&
        (!d.validFrom || new Date(d.validFrom).getTime() <= now) &&
        (!d.validUntil || new Date(d.validUntil).getTime() >= now);
      if (!active) throw new PromoLimitError(`"${d.name}" não está valendo agora.`, 'PROMO_INACTIVE', d.id);
      if (!planEligible(d, purchases)) {
        throw new PromoLimitError(`"${d.name}" é ${eligibilityLabel(d)?.toLowerCase()}: este associado não tem esse plano.`, 'PLAN_REQUIRED', d.id);
      }
      const per = perMemberLimitOf(d);
      const left = per - (mine[d.id]?.used || 0);
      if (it.quantity > left) {
        throw new PromoLimitError(
          left <= 0
            ? `Este associado já usou "${d.name}"${per > 1 ? ` (${per} de ${per})` : ''}. Cada associado pode usar ${per === 1 ? 'uma vez' : `${per} vezes`}.`
            : `Para "${d.name}" este associado ainda pode usar ${left}.`,
          'MEMBER_LIMIT',
          d.id,
        );
      }
      const total = totalLimitOf(d);
      if (total != null) {
        const reservedByOthers = othersReserved[d.id] || 0;
        const leftTotal = total - (totals[d.id] || 0) - reservedByOthers;
        if (it.quantity > leftTotal) {
          throw new PromoLimitError(
            leftTotal <= 0
              ? reservedByOthers > 0 && total - (totals[d.id] || 0) > 0
                ? `As unidades que restam de "${d.name}" estão reservadas por outros associados.`
                : `"${d.name}" esgotou.`
              : `Restam só ${leftTotal} de "${d.name}".`,
            'SOLD_OUT',
            d.id,
          );
        }
      }
    }

    await tx.$executeRawUnsafe(`DELETE FROM partner_discount_uses WHERE "validationId" = $1`, validationId);
    for (const it of items) {
      await tx.$executeRawUnsafe(
        `INSERT INTO partner_discount_uses (id, "discountId", "partnerId", "userId", "validationId", quantity, "registeredById")
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        crypto.randomUUID(),
        it.discountId,
        partnerId,
        userId,
        validationId,
        it.quantity,
        opts.registeredById || null,
      );
    }
    // quem tinha reservado: a reserva vira uso confirmado
    await confirmReservations(tx, userId, items.map((i) => i.discountId), validationId).catch(() => 0);
    return { items };
  });
}


// ---------------------------------------------------------------- exclusiva por plano

export const MAX_PLAN_WITHIN_DAYS = 3650;

export function planName(months: number) {
  return ({ 1: 'Mensal', 3: 'Trimestral', 6: 'Semestral', 12: 'Anual' } as Record<number, string>)[months] || `${months} meses`;
}

/** [] | null → null (todos). Aceita [12], ["12"], "12,6". */
export function normalizeEligiblePlans(v: any, current?: any): number[] | null {
  if (v === undefined) return eligiblePlansOf({ eligiblePlanMonths: current });
  if (v === null || v === '') return null;
  const list = (Array.isArray(v) ? v : String(v).split(',')).map((x: any) => Number(x));
  if (list.some((n) => !Number.isInteger(n) || n < 1 || n > 60)) {
    throw Object.assign(new Error('Plano inválido'), { status: 400 });
  }
  const uniq = [...new Set(list)].sort((a, b) => a - b);
  return uniq.length ? uniq : null;
}

export function normalizePlanWithinDays(v: any, current?: any): number | null {
  if (v === undefined) return current != null ? Number(current) : null;
  if (v === null || v === '' || v === 0 || v === '0') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PLAN_WITHIN_DAYS) {
    throw Object.assign(new Error('Dias inválidos'), { status: 400 });
  }
  return n;
}

export function eligiblePlansOf(d: any): number[] | null {
  const raw = d?.eligiblePlanMonths;
  if (!raw) return null;
  const list = (Array.isArray(raw) ? raw : String(raw).replace(/[{}]/g, '').split(','))
    .map((x: any) => Number(x))
    .filter((n: number) => Number.isInteger(n) && n > 0);
  return list.length ? list : null;
}

/** "Exclusivo plano Anual" · "Exclusivo planos Semestral e Anual · assinado nos últimos 30 dias" */
export function eligibilityLabel(d: any): string | null {
  const plans = eligiblePlansOf(d);
  if (!plans) return null;
  const names = plans.map(planName);
  const list = names.length === 1 ? `plano ${names[0]}` : `planos ${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`;
  const within = Number(d?.planWithinDays) > 0 ? ` · assinado nos últimos ${Number(d.planWithinDays)} dias` : '';
  return `Exclusivo ${list}${within}`;
}

export type PlanPurchase = { months: number; paidAt: Date; coverageEnd: Date };

/** Meses comprados num pagamento (plano do checkout ou, na renovação manual, os dias lançados). */
function monthsOfPayment(p: any): number | null {
  const fromCode = planMonthsFromCode(p.planCode);
  if (fromCode) return fromCode;
  if (Number(p.planMonths) > 0) return Number(p.planMonths);
  const days = Number(p.gatewayData?.days);
  if (days > 0) return Math.max(1, Math.round(days / 30.4));
  return null;
}

/** Planos pagos do associado ainda valendo (aprovados, de qualquer forma: Asaas ou renovação manual). */
export async function memberPlanPurchases(db: any, userId: string, now = Date.now()): Promise<PlanPurchase[]> {
  if (!userId) return [];
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT "planCode", "planMonths", "paidAt", "createdAt", "gatewayData"
       FROM payments
      WHERE "userId" = $1 AND type = 'MEMBERSHIP' AND status = 'APPROVED'
        AND COALESCE("paidAt", "createdAt") > NOW() - INTERVAL '10 years'
      ORDER BY COALESCE("paidAt", "createdAt") DESC LIMIT 60`,
    userId,
  );
  const out: PlanPurchase[] = [];
  for (const r of rows) {
    const months = monthsOfPayment(r);
    if (!months) continue;
    const paidAt = new Date(r.paidAt || r.createdAt);
    const coverageEnd = new Date(paidAt);
    coverageEnd.setMonth(coverageEnd.getMonth() + months);
    out.push({ months, paidAt, coverageEnd });
  }
  return out;
}

/**
 * O associado pode usar a promoção exclusiva? Precisa de um pagamento de um dos planos escolhidos
 * que ainda esteja valendo (pago há menos tempo que a duração do plano + o que ele acumulou),
 * e — se a loja escolheu — feito nos últimos N dias.
 */
export function planEligible(d: any, purchases: PlanPurchase[], now = Date.now()) {
  const plans = eligiblePlansOf(d);
  if (!plans) return true;
  const within = Number(d?.planWithinDays) > 0 ? Number(d.planWithinDays) : null;
  return purchases.some(
    (p) =>
      plans.includes(p.months) &&
      p.coverageEnd.getTime() >= now &&
      (within == null || p.paidAt.getTime() >= now - within * 86400000),
  );
}

// ---------------------------------------------------------------- reservas (o resto em promoReservations.ts)

/** Reservas ativas por promoção (opcionalmente sem as de um associado). */
export async function activeReservationCounts(db: any, discountIds: string[], exceptUserId?: string | null) {
  const out: Record<string, number> = {};
  if (!discountIds.length) return out;
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT "discountId", COUNT(*)::int AS n FROM partner_discount_reservations
      WHERE "discountId" = ANY($1::text[]) AND status = 'ACTIVE' AND "expiresAt" > NOW()
        AND ($2::text IS NULL OR "userId" <> $2)
      GROUP BY "discountId"`,
    discountIds,
    exceptUserId || null,
  );
  for (const r of rows) out[r.discountId] = Number(r.n) || 0;
  return out;
}

export async function memberActiveReservations(db: any, userId: string, discountIds: string[]) {
  const out: Record<string, { id: string; expiresAt: Date }> = {};
  if (!userId || !discountIds.length) return out;
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT id, "discountId", "expiresAt" FROM partner_discount_reservations
      WHERE "userId" = $1 AND "discountId" = ANY($2::text[]) AND status = 'ACTIVE' AND "expiresAt" > NOW()`,
    userId,
    discountIds,
  );
  for (const r of rows) out[r.discountId] = { id: r.id, expiresAt: r.expiresAt };
  return out;
}

/** No balcão: reservas do associado nas promoções registradas viram uso confirmado. */
export async function confirmReservations(tx: any, userId: string, discountIds: string[], validationId: string) {
  if (!discountIds.length) return 0;
  return tx.$executeRawUnsafe(
    `UPDATE partner_discount_reservations SET status = 'CONFIRMED', "closedAt" = NOW(), "validationId" = $3
      WHERE "userId" = $1 AND "discountId" = ANY($2::text[]) AND status = 'ACTIVE' AND "expiresAt" > NOW()`,
    userId,
    discountIds,
    validationId,
  );
}

