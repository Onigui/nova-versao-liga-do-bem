// Vercel Serverless Function - Com Prisma

import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import Busboy from 'busboy';
import fs from 'fs';
import path from 'path';
import {
  getPagBankConfig,
  normalizeBoletoAddress,
  cashInstallmentOption,
} from './lib/pagbank';
import {
  activeGateway,
  createGatewayOrder,
  gatewayCardPublicKey,
  gatewayInstallmentPlans,
  gatewayNotificationUrl,
  isDeclinedStatus,
  isPaidStatus,
  paymentsInfo,
  paymentsReady,
  HOSTED_CARD_MESSAGE,
} from './lib/gateway';
import { getAsaasConfig, verifyAsaasWebhook } from './lib/asaas';
import {
  activateMembershipFromPayment,
  ensureMembershipBillingSchema,
  getPlanByCode,
  isMembershipCurrentlyActive,
  listMembershipPlans,
  requirePaidMembership,
  syncPaymentFromGateway,
} from './lib/membershipBilling';
import { cashOnlyInstallmentOptions } from './lib/membershipPlans';
import { verifyGithubOidc } from './lib/githubOidc';
import { approveDonationFromPayment } from './lib/donations';
import { sendEmail, isEmailDeliveryConfigured } from './lib/email';
import { createAccessCode, verifyAccessCode, issueManualAccessCode, accessCodeMessage, ensureAccessCodeSchema } from './lib/accessCode';
import { handlePartnerPortal, ensurePartnerPortalSchema, listCurrentDiscounts, createPartnerAccess, formatDiscount, saveDiscount } from './lib/partnerPortal';
import { annotateWithUsage, PromoLimitError } from './lib/promoLimits';
import { reservePromo, cancelReservation, runReservationCron } from './lib/promoReservations';
import { backfillPartnerCoords, refreshPartnerCoords } from './lib/geocode';
import { describePromo } from './lib/promo';
import { dispatchDuePushCampaigns } from './lib/partnerPush';
import { handlePetHealth, isPetHealthPath } from './lib/petHealth';
import { handleCatalog, isCatalogPath } from './lib/catalog';
import { handleQuotes, isQuotePath } from './lib/quotes';
import { handleHealth, isHealthPath } from './lib/health';
import { handleReviews, isReviewPath, partnerRatings } from './lib/reviews';
import { handleNfp, isNfpPath } from './lib/nfp';
import { handleLostFound, isLostFoundPath } from './lib/lostfound';
import { handleCampaigns, isCampaignPath, campaignForDonation } from './lib/campaigns';
import { handleAccount, isAccountPath } from './lib/account';
import { handleOrgs, isOrgPath, isPlatformAdmin, userOrgId, ensureOrgSchema, currentOrgNames } from './lib/orgs';
import { HOMOLOG_PATH, captureHomologWebhook, loadLatest, reportToText, runHomologation } from './lib/pagbankHomolog';
import { handleHome } from './lib/home';
import { audienceFilter } from './lib/inbox';
import { loginBlocked, noteLoginFail, clearLoginFails, clientIp, TOO_MANY_LOGINS, sessionStillValid, revokeUserSessions, forgetSession } from './lib/authGuard';
import { dbDiagnostics, dbStatsStore, instrumentDb } from './lib/dbTiming';
import { currentOrgId, ensureIsolationSchema, isolationOn, orgScope, scopeDb, runAsSystem } from './lib/tenant';
import { withTenant } from './lib/tenantRequest';
import { handlePartnerRequests, isPartnerRequestPath } from './lib/partnerRequests';
import { handleOrgDocs, isOrgDocsPath } from './lib/orgDocs';
import { orgIdForRequest } from './lib/orgs';
import { handleOngReport, isOngReportPath } from './lib/ongReport';
import { markSchemaApplied, schemaApplied, schemaFingerprint } from './lib/schemaOnce';
import { handleAdminOverview, isAdminOverviewPath } from './lib/adminOverview';
import { decideAdminAccess, normalizeScope, isValidScope, canManageAdmins, areasFor, SCOPE_LABELS, ADMIN_SCOPES, type AdminScope } from './lib/adminAccess';
import { checkCpf, cpfInUse, isValidCpf as isValidCpfStrict } from './lib/cpf';
import { readRawBody, verifyPagBankWebhook, webhookSignatureMode } from './lib/pagbankWebhook';
import { isPushConfigured, onDeadTokens, pushConfigInfo, sendFcmDetailed, sendFcmToTokens } from './lib/push';

// Cloudinary para upload de imagens
let cloudinary: any = null;
function getCloudinary() {
  if (!cloudinary && process.env.CLOUDINARY_CLOUD_NAME) {
    try {
      cloudinary = require('cloudinary').v2;
      cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET,
      });
    } catch (error) {
      console.warn('⚠️ Cloudinary não configurado:', error);
    }
  }
  return cloudinary;
}

let prisma: PrismaClient | null = null;

// JWT_SECRET obrigatório: sem fallback fixo. Valores que já vazaram no repositório são recusados.
const LEAKED_JWT_SECRETS = new Set([
  'liga-do-bem-secret-key',
  'liga-do-bem-jwt-secret-key-2024-production',
]);
const JWT_SECRET_RAW = String(process.env.JWT_SECRET || '').trim();
const JWT_SECRET_OK = JWT_SECRET_RAW.length >= 32 && !LEAKED_JWT_SECRETS.has(JWT_SECRET_RAW);
// Se inválido, fica vazio: jwt.sign/verify lançam erro e o handler responde 503 antes de rotear.
const JWT_SECRET = JWT_SECRET_OK ? JWT_SECRET_RAW : '';

/** Token demo só é aceito com ALLOW_DEMO_ADMIN=true (nunca em produção). */
function isDemoAdminToken(token?: string | null): boolean {
  return process.env.ALLOW_DEMO_ADMIN === 'true' && String(token || '').startsWith('demo-token-');
}

/** Verifica se a requisição vem de um ADMIN (JWT com role ADMIN, via Authorization ou X-Admin-Token). */
function isAdminRequest(req: any): boolean {
  const candidates = [
    extractBearerToken(req),
    readHeader(req, 'x-admin-token'),
  ].filter(Boolean) as string[];
  for (const token of candidates) {
    if (isDemoAdminToken(token)) return true;
    if (!JWT_SECRET) continue;
    try {
      const decoded: any = jwt.verify(token, JWT_SECRET);
      if (String(decoded?.role || '').toUpperCase() === 'ADMIN') return true;
    } catch {
      // tenta o próximo cabeçalho
    }
  }
  return false;
}

type AdminAccess = { userId: string | null; email: string | null; orgId: string; isPlatform: boolean; scope: AdminScope; inactive?: boolean };
const adminScopeCache = new Map<string, { scope: AdminScope; active: boolean; at: number }>();

/** Perfil atual do administrador no banco (cache de 1 min). Desativado ou rebaixado perde o acesso já. */
async function lookupAdminScope(userId: string): Promise<{ scope: AdminScope; active: boolean }> {
  const hit = adminScopeCache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const db = getPrisma();
  if (!db) return { scope: 'GESTOR', active: true };
  try {
    const rows: any[] = await runAsSystem(() =>
      db.$queryRawUnsafe(`SELECT "adminScope", "isActive", role::text AS role FROM users WHERE id = $1`, userId),
    );
    const r = rows[0];
    const out = r && r.isActive && String(r.role).toUpperCase() === 'ADMIN'
      ? { scope: normalizeScope(r.adminScope), active: true }
      : { scope: 'GESTOR' as AdminScope, active: false };
    adminScopeCache.set(userId, { ...out, at: Date.now() });
    return out;
  } catch {
    return { scope: 'GESTOR', active: true }; // coluna ainda não criada: mantém o comportamento antigo
  }
}

/** Quem é o administrador desta requisição: equipe da plataforma ou um perfil dentro da ONG. */
async function resolveAdminAccess(req: any): Promise<AdminAccess | null> {
  const candidates = [extractBearerToken(req), readHeader(req, 'x-admin-token')].filter(Boolean) as string[];
  for (const token of candidates) {
    if (isDemoAdminToken(token)) return { userId: null, email: null, orgId: 'org_liga', isPlatform: true, scope: 'GESTOR' };
    if (!JWT_SECRET) continue;
    let decoded: any;
    try { decoded = jwt.verify(token, JWT_SECRET); } catch { continue; }
    if (String(decoded?.role || '').toUpperCase() !== 'ADMIN') continue;
    const orgId = decoded.orgId || 'org_liga';
    const isPlatform = isPlatformAdmin({ orgId, email: decoded.email, role: 'ADMIN' }, true);
    const userId = decoded.userId || decoded.id || null;
    if (isPlatform || !userId) return { userId, email: decoded.email || null, orgId, isPlatform, scope: 'GESTOR' };
    const { scope, active } = await lookupAdminScope(userId);
    return { userId, email: decoded.email || null, orgId, isPlatform: false, scope, inactive: !active };
  }
  return null;
}

/**
 * Valida e normaliza os dados de empresa vindos do admin.
 * create=true exige os obrigatórios; em update só valida o que veio.
 */
function parseCompanyInput(body: any, create: boolean): { data?: any; error?: string; field?: string } {
  const b = body || {};
  const out: any = {};
  const text = (k: string, max: number, field = k) => {
    if (b[k] === undefined) return;
    const v = b[k] === null ? '' : String(b[k]).trim();
    if (v.length > max) throw { error: `Texto muito longo (máx. ${max} caracteres)`, field };
    out[k] = v || null;
  };
  try {
    text('name', 120); text('category', 60); text('description', 2000); text('email', 160);
    text('phone', 40); text('website', 300); text('logo', 1000); text('address', 300);
    text('city', 100); text('state', 2); text('zipCode', 9); text('hours', 300);
  } catch (e: any) {
    return e;
  }
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) return { error: 'E-mail inválido', field: 'email' };
  if (out.state) {
    out.state = out.state.toUpperCase();
    if (!/^[A-Z]{2}$/.test(out.state)) return { error: 'UF deve ter 2 letras', field: 'state' };
  }
  if (out.zipCode) {
    const d = out.zipCode.replace(/\D/g, '');
    if (d.length !== 8) return { error: 'CEP deve ter 8 dígitos', field: 'zipCode' };
    out.zipCode = `${d.slice(0, 5)}-${d.slice(5)}`;
  }
  if (out.website && !/^https?:\/\//i.test(out.website)) out.website = `https://${out.website}`;
  if (out.logo && !/^https:\/\//i.test(out.logo)) return { error: 'O logo precisa ser um link https', field: 'logo' };
  for (const k of ['latitude', 'longitude']) {
    if (b[k] === undefined) continue;
    if (b[k] === null || b[k] === '') { out[k] = null; continue; }
    const n = Number(String(b[k]).replace(',', '.'));
    const lim = k === 'latitude' ? 90 : 180;
    if (!Number.isFinite(n) || Math.abs(n) > lim) return { error: `${k === 'latitude' ? 'Latitude' : 'Longitude'} inválida`, field: k };
    out[k] = n;
  }
  if (b.isActive !== undefined) out.isActive = !!b.isActive;
  else if (b.status !== undefined) out.isActive = b.status === 'active';
  if (create) {
    for (const [k, label] of [['name', 'o nome'], ['category', 'a categoria'], ['address', 'o endereço'], ['city', 'a cidade'], ['state', 'a UF'], ['zipCode', 'o CEP']]) {
      if (!out[k]) return { error: `Informe ${label}`, field: k };
    }
  } else {
    for (const k of ['name', 'category', 'address', 'city', 'state', 'zipCode']) {
      if (k in out && !out[k]) return { error: 'Nome, categoria, endereço, cidade, UF e CEP não podem ficar vazios', field: k };
    }
  }
  return { data: out };
}

/** CPF com dígitos verificadores. */
function isValidCpf(raw: string): boolean {
  const c = String(raw || '').replace(/\D/g, '');
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  const calc = (n: number) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(c[i]) * (n + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(c[9]) && calc(10) === Number(c[10]);
}

/**
 * app_versions tem um canal por "platform" (android = app do membro, android-partner = App Parceiros).
 * Versão e versionCode passam a ser únicos por canal, não globalmente.
 */
let appVersionChannelsReady = false;
async function ensureAppVersionChannels(db: any) {
  if (appVersionChannelsReady) return;
  const fp = schemaFingerprint(ensureAppVersionChannels.toString());
  if (await schemaApplied(db, 'appVersionChannels', fp)) {
    appVersionChannelsReady = true;
    return;
  }
  for (const sql of [
    // Pode existir como constraint (UNIQUE na coluna) ou como índice, depende de como a tabela nasceu
    `ALTER TABLE app_versions DROP CONSTRAINT IF EXISTS "app_versions_version_key"`,
    `ALTER TABLE app_versions DROP CONSTRAINT IF EXISTS "app_versions_versionCode_key"`,
    `DROP INDEX IF EXISTS "app_versions_version_key"`,
    `DROP INDEX IF EXISTS "app_versions_versionCode_key"`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "app_versions_platform_version_key" ON app_versions(platform, version)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "app_versions_platform_versionCode_key" ON app_versions(platform, "versionCode")`,
  ]) {
    await db.$executeRawUnsafe(sql);
  }
  await markSchemaApplied(db, 'appVersionChannels', fp);
  appVersionChannelsReady = true;
}

/** Envia e-mail de recuperação de senha. Nunca loga o código. */
async function sendPasswordResetEmail(to: string, code: string): Promise<{ ok: boolean; error?: string }> {
  return sendEmail({
    to,
    subject: `Seu código de acesso — SóciONG`,
    text: `Seu código de recuperação é: ${code}\n\nEle vale por 15 minutos.\nSe você não pediu isso, ignore este e-mail.`,
    html: `<p>Seu código de recuperação é:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;">${code}</p><p>Ele vale por <strong>15 minutos</strong>.</p><p>Se você não pediu isso, ignore este e-mail.</p>`,
  });
}

/** Estima birthDate a partir da idade atual informada (em meses). */
function birthDateFromAgeMonths(months: number, fromDate: Date = new Date()): Date {
  const d = new Date(fromDate.getTime());
  const m = Math.max(0, Math.floor(Number(months) || 0));
  d.setMonth(d.getMonth() - m);
  return d;
}

/** Calcula idade em meses completos a partir de birthDate. */
function ageMonthsFromBirthDate(birthDate: Date | string | null | undefined): number | null {
  if (!birthDate) return null;
  const birth = new Date(birthDate);
  if (Number.isNaN(birth.getTime())) return null;
  const now = new Date();
  let months =
    (now.getFullYear() - birth.getFullYear()) * 12 +
    (now.getMonth() - birth.getMonth());
  if (now.getDate() < birth.getDate()) months -= 1;
  return Math.max(0, months);
}

/** Formata idade para exibição (PT-BR). */
function formatAnimalAgeLabel(months: number | null | undefined): string {
  if (months == null || Number.isNaN(months) || months < 0) return 'N/A';
  if (months < 1) return 'Menos de 1 mês';
  if (months < 12) return months === 1 ? '1 mês' : `${months} meses`;
  const years = Math.floor(months / 12);
  const rem = months % 12;
  const yearsLabel = years === 1 ? '1 ano' : `${years} anos`;
  if (rem === 0) return yearsLabel;
  const monthsLabel = rem === 1 ? '1 mês' : `${rem} meses`;
  return `${yearsLabel} e ${monthsLabel}`;
}

/** Resolve idade atual do animal (prioriza birthDate; fallback no campo age estático). */
function resolveAnimalAge(animal: { birthDate?: Date | string | null; age?: number | null }) {
  const fromBirth = ageMonthsFromBirthDate(animal?.birthDate);
  const months = fromBirth != null ? fromBirth : (animal?.age != null ? Number(animal.age) : null);
  return {
    ageMonths: months,
    ageLabel: formatAnimalAgeLabel(months),
    age: months, // compatível com admin/forms que usam age em meses
  };
}

function getPrisma() {
  if (!prisma && process.env.DATABASE_URL) {
    // scopeDb: com MULTI_ORG_ISOLATION=on cada consulta fica presa na ONG da requisição (lib/tenant.ts)
    prisma = scopeDb(instrumentDb(new PrismaClient()));
  }
  return prisma;
}

/** Até quanto tempo depois de vencer um token ainda pode ser renovado (app fechado por semanas). */
const REFRESH_GRACE_MS = 60 * 24 * 60 * 60 * 1000;

function generateToken(payload: any) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
}

function readHeader(req: any, name: string): string | null {
  const headers = req?.headers || {};
  const value = headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()];
  if (Array.isArray(value)) return String(value[0] || '');
  return value ? String(value) : null;
}

function extractBearerToken(req: any): string | null {
  const raw = readHeader(req, 'authorization') || readHeader(req, 'Authorization') || '';
  const token = raw.replace(/^Bearer\s+/i, '').trim();
  return token || null;
}

function decodeAuthUser(req: any): { userId: string; email?: string; role?: string } {
  const token = extractBearerToken(req);
  if (!token) {
    const err: any = new Error('Token de autenticação necessário');
    err.status = 401;
    throw err;
  }
  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    const userId = decoded.userId || decoded.id;
    if (!userId) {
      const err: any = new Error('Token inválido');
      err.status = 401;
      throw err;
    }
    return { userId, email: decoded.email, role: decoded.role };
  } catch (e: any) {
    if (e?.status === 401) throw e;
    const expired = e?.name === 'TokenExpiredError';
    const err: any = new Error(expired ? 'Sessão expirada. Faça login novamente.' : 'Token inválido');
    err.status = 401;
    throw err;
  }
}

// Marca a partida a frio: a primeira requisição depois que a função acordou
let handlerWarm = false;

export default function handler(req: any, res: any) {
  // Cada requisição ganha um contador próprio de consultas ao banco (aparece na linha ⏱)
  // withTenant: escolhe a ONG da requisição (só age com MULTI_ORG_ISOLATION=on)
  return dbStatsStore.run({ q: 0, ms: 0 }, () => withTenant(req, res, handleRequest, getPrisma, JWT_SECRET));
}

/** Texto do pedido de adoção para o admin: contato informado, data/período sugeridos e mensagem. */
export function adoptionNotes(f: { name?: any; email?: any; phone?: any; message?: any; visitDate?: any; period?: any }) {
  const digits = String(f.phone || '').replace(/\D/g, '');
  const phone = digits.length === 11 ? `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`
    : digits.length === 10 ? `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}` : digits;
  const lines = ['Quer conhecer o animal para adotar.'];
  const contact = [f.name, phone, f.email].map((x) => String(x || '').trim()).filter(Boolean).join(' · ');
  if (contact) lines.push(`Contato: ${contact}`);
  const when = [f.visitDate ? `dia ${String(f.visitDate).trim()}` : '', f.period ? `período da ${String(f.period).trim().toLowerCase()}` : '']
    .filter(Boolean).join(', ');
  if (when) lines.push(`Visita sugerida: ${when}`);
  if (f.message && String(f.message).trim()) lines.push(`Mensagem: ${String(f.message).trim().slice(0, 1000)}`);
  return lines.join('\n');
}

let deadTokenHandlerSet = false;
/** Aparelho desinstalou o app / token inválido: o Firebase avisa e o token é desativado. */
function registerDeadTokenHandler() {
  if (deadTokenHandlerSet) return;
  deadTokenHandlerSet = true;
  onDeadTokens(async (tokens) => {
    const db = getPrisma();
    if (!db || !tokens.length) return;
    await db.$executeRawUnsafe(`UPDATE device_tokens SET "isActive" = false, "updatedAt" = NOW() WHERE token = ANY($1::text[])`, tokens);
    console.log(`🧹 ${tokens.length} token(s) de aparelho desativado(s) (app removido ou token inválido)`);
  });
}

/** Texto técnico (banco, Prisma, pilha de erro) não vai para quem chamou: só para o log. */
const TECH_ERROR = /prisma|invalid `|\bSQL\b|relation "|column "|syntax|violates|constraint|ECONN|ETIMEDOUT|ENOTFOUND|timeout|\n\s+at |TypeError|ReferenceError|Cannot read|undefined is not|JSON at position|pg_|P20\d\d|42P01|42703|23505/i;
export function sanitizeErrorBody(status: number, body: any): any {
  if (!(status >= 500) || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out: any = { ...body };
  for (const k of ['detail', 'details', 'stack', 'sql', 'query']) delete out[k];
  for (const k of ['error', 'message', 'warning']) {
    if (typeof out[k] === 'string' && TECH_ERROR.test(out[k])) out[k] = k === 'error' ? 'Erro interno do servidor' : undefined;
  }
  return out;
}

/** Origens que podem chamar a API com credenciais: projetos *.vercel.app, domínios SóciONG e localhost. */
export function corsOriginAllowed(origin: string): boolean {
  if (!origin) return false;
  return /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)
    || /^https:\/\/([a-z0-9-]+\.)*(sociong\.com\.br|sociong\.com|ligadobem\.org\.br|ligadobem\.com\.br)$/i.test(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

async function handleRequest(req: any, res: any) {
  if (res && typeof res.json === 'function' && !res.__sanitized) {
    const origJson = res.json.bind(res);
    res.__sanitized = true;
    res.json = (b: any) => {
      const st = Number(res.statusCode || 200);
      if (st >= 500 && b && typeof b === 'object') {
        const clean = sanitizeErrorBody(st, b);
        if (JSON.stringify(clean) !== JSON.stringify(b)) console.warn('🧽 erro técnico ocultado da resposta:', String(b.error || b.message || '').slice(0, 300), b.detail || b.details || '');
        return origJson(clean);
      }
      return origJson(b);
    };
  }
  // CORS - Permitir todos os subdomínios Vercel
  // IMPORTANTE: Headers CORS devem ser definidos ANTES de qualquer processamento
  const origin = req.headers?.origin;

  // Sempre permitir subdomínios Vercel e localhost
  const allowedOrigins = [
    'https://nova-versao-liga-do-bem-admin.vercel.app',
    'https://nova-versao-liga-do-bem-web.vercel.app',
    'https://nova-versao-liga-do-bem-pufx.vercel.app',
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:8081'
  ];
  
  let allowOrigin = '*';
  if (origin) {
    // Se for subdomínio Vercel, permitir
    if (corsOriginAllowed(origin)) {
      allowOrigin = origin;
    } else if (allowedOrigins.includes(origin)) {
      allowOrigin = origin;
    }
  }
  
  // SEMPRE definir headers CORS primeiro, antes de qualquer processamento
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token, x-admin-token, Accept, Content-Length');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length');

  // Tratar OPTIONS (preflight) imediatamente
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Get path - Vercel may pass different path formats
  // Try multiple sources: req.url, req.path, or query parameter
  let path = req.url?.replace(/\?.*$/, '') || req.path || req.query?.path || '/';
  const method = req.method || 'GET';


  // Normalize path - Vercel routes /api/(.*) to /api/index.ts
  // The path might come as /api/admin/companies/... or /admin/companies/...
  // Always normalize to include /api/ prefix for consistency
  if (!path.startsWith('/api/') && !path.startsWith('/ping')) {
    // If path starts with /admin/, add /api/ prefix
    if (path.startsWith('/admin/')) {
      path = '/api' + path;
    }
    // If path is just /, keep it
    else if (path !== '/') {
      // For other paths, try to add /api/ if it looks like an API route
      path = '/api' + (path.startsWith('/') ? '' : '/') + path;
    }
  }
  

  // Uma linha por requisição: rota, status, tempo e se a função tinha acabado de acordar (partida a frio).
  // Serve para medir onde está a lentidão nos logs da Vercel (procure por "⏱").
  const startedAt = Date.now();
  const coldStart = !handlerWarm;
  handlerWarm = true;
  const dbStats = dbStatsStore.getStore();
  if (typeof res?.on === 'function') {
    res.on('finish', () => {
      const dbPart = dbStats && dbStats.q ? ` db=${dbStats.q}q/${dbStats.ms}ms` : '';
      console.log(`⏱ ${method} ${path} ${res.statusCode} ${Date.now() - startedAt}ms${dbPart}${coldStart ? ' cold' : ''}`);
    });
  }

  // Falha fechada: sem JWT_SECRET forte a API não autentica ninguém.
  if (!JWT_SECRET_OK && path !== '/api/ping' && path !== '/ping') {
    console.error('❌ JWT_SECRET ausente, curto (<32) ou igual a um valor vazado. Configure na Vercel.');
    return res.status(503).json({ error: 'Servidor sem configuração de segurança (JWT_SECRET).' });
  }

  registerDeadTokenHandler();

  // Trava global de admin: toda rota administrativa exige JWT de ADMIN (exceto o próprio login).
  const isAdminRoute =
    (path.startsWith('/api/admin/') && path !== '/api/admin/login') ||
    path.startsWith('/api/notifications/admin/') ||
    path.startsWith('/api/platform/');
  if (isAdminRoute && !isAdminRequest(req)) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  // Perfis de administrador: a equipe da plataforma passa; a ONG só entra nas áreas do perfil dela
  if (isAdminRoute || path === '/api/app/versions/publish') {
    const access = await resolveAdminAccess(req);
    (req as any).__adminAccess = access;
    if (access?.inactive) return res.status(401).json({ error: 'Seu acesso de administrador foi desativado' });
    if (access) {
      const decision = decideAdminAccess({ path, method, isPlatform: access.isPlatform, scope: access.scope });
      if (!decision.ok) { const d = decision as { status: number; error: string }; return res.status(d.status).json({ error: d.error }); }
    }
  }
  // Sessão encerrada: conta desativada/excluída ou senha trocada derruba tokens antigos (cache de 30s)
  if (!path.startsWith('/api/auth/') && !path.startsWith('/api/webhooks/') && !path.includes('/cron/') && path !== '/api/ping') {
    const dbSess = getPrisma();
    const sessTokens = [extractBearerToken(req), readHeader(req, 'x-admin-token')].filter(Boolean) as string[];
    if (dbSess) {
      for (const t of sessTokens) {
        if (isDemoAdminToken(t)) continue;
        let d: any = null;
        try { d = jwt.verify(t, JWT_SECRET); } catch { continue; }
        const uid = d?.userId || d?.id;
        if (uid && !(await sessionStillValid(dbSess, String(uid), Number(d?.iat || 0)))) {
          return res.status(401).json({ error: 'Sua sessão foi encerrada. Entre de novo.', code: 'SESSION_REVOKED' });
        }
      }
    }
  }
  // Várias ONGs: cria a tabela de ONGs e a coluna "orgId" (uma vez por instância; não bloqueia)
  {
    const dbOrg = getPrisma();
    if (dbOrg) {
      // Esperado, nunca "solto": DDL disparado em segundo plano podia ficar pela metade quando a
      // Vercel congela a função depois da resposta, deixando uma transação aberta segurando a trava
      // da tabela (foi o que derrubou o login). A passada de isolamento só roda com a chave ligada;
      // desligada, ela roda pelo botão/autoteste da plataforma (POST /api/platform/isolation).
      try {
        await ensureOrgSchema(dbOrg);
        if (isolationOn()) {
          const r = await ensureIsolationSchema(dbOrg);
          if (r.errors.length) console.warn('⚠️ isolamento:', r.errors.slice(0, 5).join(' | '));
        }
      } catch (e: any) {
        console.warn('⚠️ ensureOrgSchema/isolamento:', e?.message);
      }
    }
  }
  
  // DEBUG: Log específico para o endpoint de update/check
  if (path.includes('update/check') || req.url?.includes('update/check')) {
    console.log('🔍🔍🔍 DEBUG update/check ANTES dos endpoints:', {
      path,
      method,
      'req.url': req.url,
      'req.path': req.path,
      'path === /api/app/update/check': path === '/api/app/update/check',
      'method === GET': method === 'GET',
      'matches condition': path === '/api/app/update/check' && method === 'GET'
    });
  }
  
  // Parse body if present (skip for multipart/form-data - will be handled by busboy)
  const contentType = req.headers['content-type'] || '';
  const isMultipart = contentType.includes('multipart/form-data');
  
  let body = req.body;
  if (!isMultipart && req.method !== 'GET' && req.method !== 'HEAD' && typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      // Body might already be parsed
    }
  }
  if (!body && !isMultipart) body = {};
  
  // Store parsed body (for non-multipart requests)
  if (!isMultipart) {
    req.body = body;
  }

  try {
    // Catálogo padrão da Liga e tabela de preços dos parceiros
    if (isCatalogPath(path)) {
      const handled = await handleCatalog({
        req, res, path, method, body, db: getPrisma(),
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Admin: diagnóstico da conexão com o banco (tempo de ida e volta, para onde conecta; sem senha)
    if (path === '/api/admin/diagnostics/db' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      const diag = await dbDiagnostics(db);
      console.log('🩺 Diagnóstico do banco:', JSON.stringify(diag));
      return res.status(200).json(diag);
    }

    // Admin: homologação PagBank no SANDBOX (gera o anexo de requests/responses pedido pelo PagBank)
    if (path === HOMOLOG_PATH) {
      const db = getPrisma();
      if (method === 'POST') {
        const token = String(process.env.PAGBANK_SANDBOX_TOKEN || '').trim();
        if (!token) {
          return res.status(400).json({ error: 'Falta o token de sandbox: cadastre PAGBANK_SANDBOX_TOKEN na Vercel e faça o redeploy.', code: 'NO_SANDBOX_TOKEN' });
        }
        const apiBase = (process.env.API_PUBLIC_URL || process.env.BACKEND_URL || 'https://nova-versao-liga-do-bem.vercel.app').replace(/\/$/, '');
        const retryDelaysMs = process.env.HOMOLOG_RETRY_MS ? String(process.env.HOMOLOG_RETRY_MS).split(',').map(Number) : undefined;
        const report = await runHomologation(db, { token, notificationUrl: `${apiBase}/api/webhooks/pagbank`, retryDelaysMs });
        return res.status(200).json({ ...report, text: reportToText(report) });
      }
      if (method === 'GET') {
        if (!db) return res.status(503).json({ error: 'Database not configured' });
        const latest = await loadLatest(db);
        if (!latest) return res.status(404).json({ error: 'Ainda não há relatório. Rode a homologação primeiro.' });
        return res.status(200).json({ ...latest, text: reportToText(latest.report, latest.webhooks) });
      }
    }

    // Admin: teste de push — manda um aviso para os aparelhos de um usuário e mostra a resposta do Firebase por aparelho
    if (path === '/api/admin/diagnostics/push' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      const config = pushConfigInfo();
      const email = String(body?.email || '').trim().toLowerCase();
      let userId = '';
      if (email) {
        const u: any[] = await db.$queryRawUnsafe(`SELECT id FROM users WHERE lower(email) = $1 LIMIT 1`, email);
        if (!u[0]) return res.status(404).json({ error: 'Nenhum usuário com esse e-mail', config });
        userId = String(u[0].id);
      } else {
        try { userId = String(decodeAuthUser(req)?.userId || ''); } catch { userId = ''; }
      }
      const rows: any[] = userId
        ? await db.$queryRawUnsafe(
            `SELECT token, platform, "isActive", "updatedAt" FROM device_tokens WHERE "userId" = $1 ORDER BY "updatedAt" DESC`,
            userId,
          )
        : [];
      const active = rows.filter((r) => r.isActive);
      const sent = await sendFcmDetailed(active.map((r) => r.token), {
        title: '🔔 Teste de aviso da Liga do Bem',
        body: 'Se este aviso apareceu com o app fechado, está tudo certo!',
        data: { screen: 'Notifications' },
      });
      const devices = rows.map((r) => {
        const out = sent.results.find((x) => x.token === r.token);
        return {
          app: r.platform === 'android-partner' ? 'Parceiros' : 'Membros',
          token: `…${String(r.token).slice(-8)}`,
          isActive: !!r.isActive,
          updatedAt: r.updatedAt,
          ok: out ? out.ok : null,
          code: out?.code || null,
          message: out?.message || null,
        };
      });
      console.log('🩺 Teste de push:', JSON.stringify({ config: { ...config, clientEmail: undefined }, devices, error: sent.error }));
      return res.status(200).json({ config, devices, success: sent.success, attempted: sent.attempted, error: sent.error || null });
    }

    // Admin: painel inicial (indicadores + "precisa da sua atenção") e acompanhamento de orçamentos
    if (isAdminOverviewPath(path)) {
      const handled = await handleAdminOverview({ req, res, path, method, db: getPrisma(), isAdmin: isAdminRequest(req) });
      if (handled) return;
    }

    // Tela inicial em uma chamada (carteirinha, para você, pets, promoções perto)
    if (path === '/api/home') {
      const handled = await handleHome({ req, res, path, method, db: getPrisma(), authUser: () => decodeAuthUser(req) });
      if (handled) return;
    }

    // Relatório da ONG (acesso só de leitura) e os acessos que a equipe da plataforma cria
    if (isOngReportPath(path)) {
      let claims: any = null;
      for (const t of [extractBearerToken(req), readHeader(req, 'x-admin-token')].filter(Boolean) as string[]) {
        try { claims = jwt.verify(t, JWT_SECRET); break; } catch { claims = null; }
      }
      const isAdm = isAdminRequest(req);
      const handled = await handleOngReport({
        req, res, path, method, body, db: getPrisma(), jwtSecret: JWT_SECRET,
        platformEmail: claims?.email || null,
        isPlatform: !!(isAdm && claims && claims.kind !== 'ong_report' && isPlatformAdmin({ orgId: claims.orgId || 'org_liga', email: claims.email, role: claims.role }, isAdm)),
      });
      if (handled) return;
    }

    // Várias ONGs: lista pública, configuração da ONG e área da equipe da plataforma
    if (isOrgPath(path)) {
      let decoded: any = null;
      const handled = await handleOrgs({
        req, res, path, method, body, db: getPrisma(), isAdmin: isAdminRequest(req),
        auth: () => {
          if (decoded) return decoded;
          for (const t of [extractBearerToken(req), readHeader(req, 'x-admin-token')].filter(Boolean) as string[]) {
            try { decoded = jwt.verify(t, JWT_SECRET); return decoded; } catch { /* próximo */ }
          }
          return null;
        },
      });
      if (handled) return;
    }

    // "Quero ser parceiro": pedido da empresa para uma ONG (App Parceiros) e a lista no painel
    if (isPartnerRequestPath(path)) {
      let adminEmail: string | null = null;
      try { adminEmail = (jwt.verify(extractBearerToken(req) || readHeader(req, 'x-admin-token') || '', JWT_SECRET) as any)?.email || null; } catch { adminEmail = null; }
      const handled = await handlePartnerRequests({ req, res, path, method, body, db: getPrisma(), isAdmin: isAdminRequest(req), adminEmail });
      if (handled) return;
    }

    // Textos de cada ONG (Sobre, termos, privacidade, adoção) e dados públicos da ONG para o app
    if (isOrgDocsPath(path)) {
      const tokenOf = () => {
        for (const t of [extractBearerToken(req), readHeader(req, 'x-admin-token')]) {
          if (!t || !JWT_SECRET) continue;
          try { return jwt.verify(t, JWT_SECRET) as any; } catch { /* próximo */ }
        }
        return null;
      };
      const isAdmin = isAdminRequest(req);
      const handled = await handleOrgDocs({
        req, res, path, method, body, db: getPrisma(), isAdmin,
        auth: tokenOf,
        adminOrgId: () => orgIdForRequest(req, tokenOf(), isAdmin),
      });
      if (handled) return;
    }

    // Exclusão de conta (app e página web)
    if (isAccountPath(path)) {
      const handled = await handleAccount({ req, res, path, method, body, db: getPrisma(), authUser: () => decodeAuthUser(req) });
      if (handled) return;
    }

    // "Resgatar" promoção = reserva com prazo de uma unidade (só promoções com estoque)
    const reserveMatch = path.match(/^\/api\/promos\/([^/]+)\/reserve$/);
    if ((reserveMatch && (method === 'POST' || method === 'DELETE')) || path === '/api/cron/promo-reservations') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        await ensurePartnerPortalSchema(db);
        if (path === '/api/cron/promo-reservations') {
          return res.status(200).json(await runReservationCron(db));
        }
        let userId: string;
        try {
          userId = decodeAuthUser(req).userId;
        } catch {
          return res.status(401).json({ error: 'Entre na sua conta para resgatar' });
        }
        const discountId = reserveMatch![1];
        let result: any = null;
        if (method === 'POST') result = await reservePromo(db, userId, discountId);
        else await cancelReservation(db, userId, discountId);
        const rows: any[] = await db.$queryRawUnsafe(`SELECT * FROM partner_discounts WHERE id = $1`, discountId);
        const [discount] = rows[0] ? await annotateWithUsage(db, [{ ...formatDiscount(rows[0]), partnerId: rows[0].partnerId }], userId) : [null];
        return res.status(method === 'POST' && !result?.existing ? 201 : 200).json({
          message: method === 'POST' ? 'Reservado para você' : 'Reserva cancelada',
          reservation: result?.reservation || null,
          discount,
        });
      } catch (e: any) {
        if (e instanceof PromoLimitError) return res.status(409).json({ error: e.message, code: e.code, discountId: e.discountId || null });
        console.error('❌ Reserva de promoção:', e);
        return res.status(500).json({ error: 'Não foi possível reservar agora' });
      }
    }

    // Vaquinhas: campanhas de arrecadação da ONG (ex.: cirurgia de um animal)
    if (isCampaignPath(path)) {
      const handled = await handleCampaigns({
        req, res, path, method, body, db: getPrisma(),
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Achados e perdidos com mapa (avisos, fotos, alertas por perto, página para compartilhar)
    if (isLostFoundPath(path)) {
      const handled = await handleLostFound({
        req, res, path, method, body, db: getPrisma(),
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Nota Fiscal Paulista: passo a passo, "já fiz" e conferência pela lista de doadores
    if (isNfpPath(path)) {
      const handled = await handleNfp({
        req, res, path, method, body, db: getPrisma(),
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Histórico de saúde do pet (tutor e veterinário no atendimento)
    if (isHealthPath(path)) {
      const handled = await handleHealth({
        req, res, path, method, body, db: getPrisma(),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Avaliações dos parceiros (só de quem foi atendido)
    if (isReviewPath(path)) {
      const handled = await handleReviews({
        req, res, path, method, body, db: getPrisma(),
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Orçamento em tempo real (antes da carteira: /api/partner/pets/visits/:id/quote é daqui)
    if (isQuotePath(path)) {
      const handled = await handleQuotes({
        req, res, path, method, body, db: getPrisma(),
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Carteira de vacinação carimbada (tutor, veterinário parceiro, admin, link público, lembretes)
    if (isPetHealthPath(path)) {
      const handled = await handlePetHealth({
        req, res, path, method, body, db: getPrisma(), jwtSecret: JWT_SECRET,
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // Portal do parceiro, acessos de parceiro no admin e QR assinado da carteirinha
    if (
      path.startsWith('/api/partner/') ||
      path === '/api/membership/card-token' ||
      /^\/api\/partners\/[^/]+\/logo$/.test(path) ||
      path.startsWith('/api/admin/partners/') ||
      path.startsWith('/api/admin/partner-')
    ) {
      const handled = await handlePartnerPortal({
        req, res, path, method, body, db: getPrisma(), jwtSecret: JWT_SECRET,
        isAdmin: isAdminRequest(req),
        authUser: () => decodeAuthUser(req),
      });
      if (handled) return;
    }

    // GET transparency summary (public)
    if (path === '/api/transparency/summary' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const period = (req.query?.period || 'month').toString();
        const now = new Date();
        let start = new Date(now.getFullYear(), now.getMonth(), 1);
        if (period === 'quarter') {
          const q = Math.floor(now.getMonth() / 3) * 3;
          start = new Date(now.getFullYear(), q, 1);
        } else if (period === 'year') {
          start = new Date(now.getFullYear(), 0, 1);
        }

        const donationsAgg: any[] = await db.$queryRawUnsafe(
          `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*)::int AS count
           FROM donations
           WHERE status = 'APPROVED' AND "createdAt" >= $1`,
          start
        );

        const membershipsAgg: any[] = await db.$queryRawUnsafe(
          `SELECT COALESCE(SUM("monthlyFee"), 0) AS total, COUNT(*)::int AS count
           FROM memberships
           WHERE status = 'ACTIVE'`
        );

        const expenseRows: any[] = await db.$queryRawUnsafe(
          `SELECT e.category, COALESCE(SUM(e.amount), 0) AS total
           FROM financial_expenses e
           INNER JOIN financial_reports r ON r.id = e."reportId"
           WHERE r."isPublished" = true
             AND r.year = $1
             AND (r.month IS NULL OR r.month >= $2)
           GROUP BY e.category
           ORDER BY total DESC`,
          now.getFullYear(),
          period === 'year' ? 1 : period === 'quarter' ? Math.floor(now.getMonth() / 3) * 3 + 1 : now.getMonth() + 1
        );

        const categoryLabels: Record<string, { name: string; color: string }> = {
          FOOD: { name: 'Alimentação', color: '#10B981' },
          VETERINARY: { name: 'Veterinário', color: '#3B82F6' },
          INFRASTRUCTURE: { name: 'Abrigo', color: '#F59E0B' },
          MEDICATIONS: { name: 'Medicamentos', color: '#8B5CF6' },
          EVENTS: { name: 'Eventos', color: '#EC4899' },
          ADMINISTRATIVE: { name: 'Administrativo', color: '#6B7280' },
          TRANSPORT: { name: 'Transporte', color: '#14B8A6' },
          OTHER: { name: 'Outros', color: '#EC4899' },
        };

        const expensesTotal = (expenseRows || []).reduce(
          (sum, row) => sum + parseFloat(row.total?.toString?.() || '0'),
          0
        );

        const categories = (expenseRows || []).map((row) => {
          const value = parseFloat(row.total?.toString?.() || '0');
          const meta = categoryLabels[row.category] || {
            name: row.category,
            color: '#6B7280',
          };
          return {
            name: meta.name,
            value,
            percentage: expensesTotal > 0 ? (value / expensesTotal) * 100 : 0,
            color: meta.color,
          };
        });

        const donationsTotal = parseFloat(donationsAgg?.[0]?.total?.toString?.() || '0');
        const membershipsTotal = parseFloat(membershipsAgg?.[0]?.total?.toString?.() || '0');
        // Receita do período: doações no período + mensalidades ativas (referência)
        const income = donationsTotal + (period === 'month' ? membershipsTotal : membershipsTotal);
        const expenses = expensesTotal;
        const balance = income - expenses;

        const recentDonations: any[] = await db.$queryRawUnsafe(
          `SELECT d.amount, d."createdAt", d."isAnonymous", d."donorName", u.name AS user_name
           FROM donations d
           LEFT JOIN users u ON u.id = d."userId"
           WHERE d.status = 'APPROVED'
           ORDER BY d."createdAt" DESC
           LIMIT 8`
        );

        const recentExpenses: any[] = await db.$queryRawUnsafe(
          `SELECT e.description, e.amount, e."createdAt", e.category
           FROM financial_expenses e
           INNER JOIN financial_reports r ON r.id = e."reportId"
           WHERE r."isPublished" = true
           ORDER BY e."createdAt" DESC
           LIMIT 8`
        );

        const transactions = [
          ...(recentDonations || []).map((d) => ({
            type: 'income',
            title: d.isAnonymous
              ? 'Doação anônima'
              : `Doação - ${d.donorName || d.user_name || 'Membro'}`,
            amount: parseFloat(d.amount?.toString?.() || '0'),
            date: d.createdAt,
          })),
          ...(recentExpenses || []).map((e) => ({
            type: 'expense',
            title: e.description || e.category,
            amount: parseFloat(e.amount?.toString?.() || '0'),
            date: e.createdAt,
          })),
        ]
          .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
          .slice(0, 10);

        return res.status(200).json({
          period,
          income,
          expenses,
          balance,
          donations: donationsTotal,
          memberships: membershipsTotal,
          categories,
          transactions,
        });
      } catch (error: any) {
        console.error('❌ Erro transparency summary:', error);
        return res.status(500).json({
          error: 'Erro ao carregar transparência',
          detail: error?.message || String(error),
        });
      }
    }

    // Ping
    if (path === '/api/ping' || path === '/ping') {
      return res.status(200).json({ status: 'ok', timestamp: new Date().toISOString(), hasDb: !!process.env.DATABASE_URL });
    }

    // GET /api/app/update/check - Verificar atualizações (public - for mobile app)
    // MOVENDO PARA O TOPO PARA GARANTIR QUE SEJA EXECUTADO
    if (path === '/api/app/update/check' && method === 'GET') {
      console.log('✅✅✅ [update/check] Rota detectada NO TOPO! Path:', path, 'Method:', method);
      const db = getPrisma();
      if (!db) {
        console.error('❌ [update/check] Database not available');
        return res.status(503).json({
          error: 'Database not available'
        });
      }
      
      try {
        const { version, versionCode } = req.query;
        // Canal de atualização: app do membro (padrão) ou App Parceiros
        const updatePlatform = String(req.query?.app || '').toLowerCase() === 'partner' ? 'android-partner' : 'android';
        
        console.log('🔍 [update/check] Verificando atualizações...', {
          version,
          versionCode,
          query: req.query
        });

        // Buscar a versão mais recente ativa
        const latestVersion = await db.appVersion.findFirst({
          where: {
            isActive: true,
            platform: updatePlatform
          },
          orderBy: {
            versionCode: 'desc'
          }
        });

        console.log('📦 [update/check] Versão mais recente no banco:', latestVersion ? {
          id: latestVersion.id,
          version: latestVersion.version,
          versionCode: latestVersion.versionCode,
          isActive: latestVersion.isActive,
          apkUrl: latestVersion.apkUrl
        } : 'Nenhuma versão encontrada');

        if (!latestVersion) {
          console.log('ℹ️ [update/check] Nenhuma versão ativa encontrada');
          return res.json({
            hasUpdate: false,
            message: 'Nenhuma versão disponível'
          });
        }

        // Garantir que versionCode seja número
        const currentVersionCode = versionCode ? parseInt(String(versionCode), 10) : 0;
        const latestVersionCode = typeof latestVersion.versionCode === 'number' 
          ? latestVersion.versionCode 
          : parseInt(String(latestVersion.versionCode), 10);
        
        const hasUpdate = latestVersionCode > currentVersionCode;
        
        console.log('🔍 [update/check] Comparação:', {
          currentVersionCode,
          currentVersionCodeType: typeof currentVersionCode,
          latestVersionCode,
          latestVersionCodeType: typeof latestVersionCode,
          hasUpdate,
          currentVersion: version,
          latestVersion: latestVersion.version,
          comparison: `${latestVersionCode} > ${currentVersionCode} = ${hasUpdate}`
        });

        let apkUrl = null;
        if (hasUpdate && latestVersion.apkUrl) {
          const raw = String(latestVersion.apkUrl);
          const publicOrigin = (
            process.env.API_PUBLIC_URL ||
            (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null) ||
            'https://nova-versao-liga-do-bem.vercel.app'
          ).replace(/\/+$/, '');

          if (/^https?:\/\//i.test(raw)) {
            apkUrl = raw;
          } else if (raw.startsWith('/')) {
            apkUrl = `${publicOrigin}${raw}`;
          } else {
            apkUrl = `${publicOrigin}/api/app/update/apk/${latestVersion.id}`;
          }
        } else if (hasUpdate) {
          apkUrl = `https://nova-versao-liga-do-bem.vercel.app/api/app/update/apk/${latestVersion.id}`;
        }

        const responseData = {
          hasUpdate,
          currentVersion: version || null,
          currentVersionCode,
          latestVersionCode,
          latestVersion: hasUpdate ? {
            version: latestVersion.version,
            versionCode: latestVersionCode,
            releaseNotes: latestVersion.releaseNotes,
            isMandatory: latestVersion.isMandatory,
            apkSize: latestVersion.apkSize,
            apkUrl,
            versionId: latestVersion.id,
          } : null,
        };
        
        console.log('📤 [update/check] Enviando resposta:', JSON.stringify(responseData, null, 2));
        return res.json(responseData);
      } catch (error: any) {
        console.error('❌ [update/check] Erro ao verificar atualizações:', error);
        return res.status(500).json({
          error: 'Erro ao verificar atualizações',
          message: error.message
        });
      }
    }

    // Publicar versão do app (CI / admin com token) — registra APK para update in-app
    if (path === '/api/app/versions/publish' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const ciToken = process.env.CI_APP_PUBLISH_TOKEN || process.env.APP_UPDATE_CI_TOKEN;
        const authHeader = (req.headers['x-ci-token'] || req.headers['x-admin-token'] || '').toString();
        const bearer = (req.headers?.authorization || '').toString().replace(/^Bearer\s+/i, '');
        const token = authHeader || bearer;

        let authorized = false;
        // 1) CI do GitHub via OIDC (sem segredo): só builds de push/dispatch na master deste repo.
        const oidcToken = (req.headers['x-github-oidc'] || '').toString().trim();
        if (oidcToken) {
          try {
            const claims: any = await verifyGithubOidc(oidcToken);
            authorized = true;
            console.log(`✅ Publicação autorizada via OIDC: ${claims.repository}@${claims.ref} run ${claims.run_id}`);
          } catch (oidcErr: any) {
            console.warn('⚠️ OIDC recusado na publicação:', oidcErr?.message);
            return res.status(401).json({ error: 'Token OIDC inválido', detail: oidcErr?.message });
          }
        }
        // 2) Segredo compartilhado (opcional) ou admin logado.
        if (!authorized && ciToken && token && token === ciToken) authorized = true;
        if (!authorized && token) {
          if (isDemoAdminToken(token)) authorized = true;
          else {
            try {
              const decoded: any = jwt.verify(token, JWT_SECRET);
              authorized = decoded?.role === 'ADMIN';
            } catch { /* ignore */ }
          }
        }
        if (!authorized) {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        const version = (body?.version || '').toString().trim();
        const versionCode = parseInt(String(body?.versionCode || '0'), 10);
        const apkUrl = (body?.apkUrl || '').toString().trim();
        const releaseNotes = body?.releaseNotes ? String(body.releaseNotes) : null;
        const isMandatory = !!body?.isMandatory;
        const apkSize = body?.apkSize != null ? parseInt(String(body.apkSize), 10) : null;
        const platform = (body?.platform || 'android').toString();
        if (!['android', 'android-partner', 'ios'].includes(platform)) {
          return res.status(400).json({ error: 'platform inválida' });
        }

        if (!version || !versionCode || !apkUrl) {
          return res.status(400).json({
            error: 'version, versionCode e apkUrl são obrigatórios',
          });
        }

        await ensureAppVersionChannels(db);

        // Desativa outras versões ativas da mesma plataforma
        await db.$executeRawUnsafe(
          `UPDATE app_versions SET "isActive" = false, "updatedAt" = NOW()
           WHERE platform = $1 AND version <> $2`,
          platform,
          version
        );

        const existing: any[] = await db.$queryRawUnsafe(
          `SELECT id FROM app_versions WHERE version = $1 AND platform = $2 LIMIT 1`,
          version,
          platform
        );

        let id = existing?.[0]?.id;
        if (id) {
          await db.$executeRawUnsafe(
            `UPDATE app_versions SET
               "versionCode" = $1,
               "apkUrl" = $2,
               "apkSize" = $3,
               "releaseNotes" = $4,
               "isMandatory" = $5,
               "isActive" = true,
               platform = $6,
               "updatedAt" = NOW()
             WHERE id = $7`,
            versionCode,
            apkUrl,
            apkSize,
            releaseNotes,
            isMandatory,
            platform,
            id
          );
        } else {
          id = require('crypto').randomUUID();
          await db.$executeRawUnsafe(
            `INSERT INTO app_versions
              (id, version, "versionCode", "apkUrl", "apkSize", "releaseNotes",
               "isMandatory", "isActive", platform, "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, NOW(), NOW())`,
            id,
            version,
            versionCode,
            apkUrl,
            apkSize,
            releaseNotes,
            isMandatory,
            platform
          );
        }

        return res.status(200).json({
          message: 'Versão publicada para atualização in-app',
          id,
          version,
          versionCode,
          apkUrl,
        });
      } catch (error: any) {
        console.error('❌ Publish app version error:', error);
        return res.status(500).json({
          error: 'Erro ao publicar versão',
          detail: error?.message,
        });
      }
    }

    // Admin login (usuário real com role ADMIN no banco)
    if (path === '/api/admin/login' && method === 'POST') {
      const db = getPrisma();
      const email = String(body?.email || '').trim().toLowerCase();
      const password = String(body?.password || '');
      if (!email || !password) {
        return res.status(400).json({ error: 'Email e senha são obrigatórios' });
      }
      const ipAdm = clientIp(req);
      if (db && (await loginBlocked(db, 'admin', email, ipAdm))) {
        return res.status(429).json({ error: TOO_MANY_LOGINS, code: 'TOO_MANY_ATTEMPTS' });
      }

      if (db) {
        try {
          const user = await db.user.findUnique({ where: { email } });
          if (user && user.isActive) {
            const ok = await bcrypt.compare(password, user.password);
            if (ok) await clearLoginFails(db, 'admin', email);
            if (ok && String(user.role).toUpperCase() === 'ADMIN') {
              const token = generateToken({
                userId: user.id,
                email: user.email,
                role: 'ADMIN',
                orgId: await userOrgId(db, user.id),
              });
              return res.status(200).json({
                success: true,
                token,
                user: {
                  id: user.id,
                  name: user.name,
                  email: user.email,
                  role: 'ADMIN',
                },
              });
            }
            if (ok && String(user.role).toUpperCase() !== 'ADMIN') {
              return res.status(403).json({
                error: 'Esta conta não tem permissão de administrador',
              });
            }
          }
        } catch (error: any) {
          console.error('❌ Admin login DB error:', error);
        }
      }

      // Fallback demo apenas se ALLOW_DEMO_ADMIN=true (não use em produção)
      if (
        process.env.ALLOW_DEMO_ADMIN === 'true' &&
        email === 'admin@ligadobem.com' &&
        (password === 'admin123' || password === 'demo123')
      ) {
        return res.status(200).json({
          success: true,
          token: 'demo-token-' + Date.now(),
          user: { id: 'demo-1', name: 'Admin Demo', email, role: 'ADMIN' },
        });
      }

      if (db) await noteLoginFail(db, 'admin', email, ipAdm);
      return res.status(401).json({ error: 'Credenciais inválidas' });
    }

    if (path === '/api/admin/verify' && method === 'GET') {
      try {
        const auth = decodeAuthUser(req);
        if (String(auth.role || '').toUpperCase() !== 'ADMIN') {
          return res.status(403).json({ error: 'Não autorizado' });
        }
        const acc: AdminAccess | null = (req as any).__adminAccess || null;
        const scope = acc?.scope || 'GESTOR';
        return res.status(200).json({
          ok: true, userId: auth.userId, role: 'ADMIN',
          isPlatform: !!acc?.isPlatform, adminScope: scope, areas: acc?.isPlatform ? areasFor('GESTOR') : areasFor(scope),
        });
      } catch (e: any) {
        const token = extractBearerToken(req) || '';
        if (isDemoAdminToken(token)) {
          return res.status(200).json({ ok: true, demo: true, role: 'ADMIN' });
        }
        return res.status(401).json({ error: e?.message || 'Token inválido' });
      }
    }

    if (path === '/api/admin/system-status' && method === 'GET') {
      return res.status(200).json({
        pagbankConfigured: getPagBankConfig().configured,
        pagbankEnv: getPagBankConfig().env,
        asaasConfigured: getAsaasConfig().configured,
        asaasEnv: getAsaasConfig().env,
        asaasSplit: Boolean(String(process.env.ASAAS_PLATFORM_WALLET_ID || '').trim()),
        paymentsGateway: activeGateway(),
        paymentsReady: paymentsReady(),
        fcmConfigured: isPushConfigured(),
        demoAdminEnabled: process.env.ALLOW_DEMO_ADMIN === 'true',
        databaseConfigured: Boolean(getPrisma()),
      });
    }

    if (path === '/api/admin/users/role' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const email = String(body?.email || '').trim().toLowerCase();
        const role = String(body?.role || '').toUpperCase();
        if (!email || !['ADMIN', 'MEMBER', 'VOLUNTEER', 'PARTNER'].includes(role)) {
          return res.status(400).json({ error: 'email e role válidos são obrigatórios' });
        }
        const acc: AdminAccess | null = (req as any).__adminAccess || null;
        if (acc && !canManageAdmins(acc.isPlatform, acc.scope)) {
          return res.status(403).json({ error: 'Só o Gestor da ONG muda perfis de acesso' });
        }
        if (body?.adminScope !== undefined && body?.adminScope !== null && body?.adminScope !== '' && !isValidScope(body.adminScope)) {
          return res.status(400).json({ error: 'Tipo de acesso inválido', field: 'adminScope' });
        }
        // A ONG só mexe em quem é dela; a equipe da plataforma mexe em qualquer um
        const found: any[] = await runAsSystem(() => db.$queryRawUnsafe(
          `SELECT id, COALESCE("orgId", 'org_liga') AS "orgId" FROM users WHERE lower(email) = $1 LIMIT 1`, email));
        if (!found[0] || (acc && !acc.isPlatform && found[0].orgId !== acc.orgId)) {
          return res.status(404).json({ error: 'Usuário não encontrado nesta ONG' });
        }
        if (acc && acc.userId === found[0].id && role !== 'ADMIN') {
          return res.status(400).json({ error: 'Você não pode tirar o seu próprio acesso de administrador' });
        }
        const user = await db.user.update({
          where: { email },
          data: { role: role as any },
          select: { id: true, email: true, name: true, role: true },
        });
        const scope = role === 'ADMIN' ? normalizeScope(body?.adminScope) : null;
        await db.$executeRawUnsafe(`UPDATE users SET "adminScope" = $2 WHERE id = $1`, user.id, scope).catch(() => null);
        adminScopeCache.delete(user.id);
        return res.status(200).json({ message: 'Perfil atualizado', user: { ...user, adminScope: scope } });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao atualizar perfil' });
      }
    }

    // Registrar token FCM do app
    if (path === '/api/notifications/register' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const { userId } = decodeAuthUser(req);
        const token = String(body?.token || '').trim();
        const platform = String(body?.platform || 'android').toLowerCase();
        // O App Parceiros não entra no tópico geral: não recebe os avisos enviados aos membros.
        const isPartnerApp = String(body?.app || '').toLowerCase() === 'partner';
        if (!token) return res.status(400).json({ error: 'token é obrigatório' });

        const id = require('crypto').randomUUID();
        await db.$executeRawUnsafe(
          `INSERT INTO device_tokens (id, "userId", token, platform, "isActive", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, true, NOW(), NOW())
           ON CONFLICT (token) DO UPDATE SET
             "userId" = EXCLUDED."userId",
             platform = EXCLUDED.platform,
             "isActive" = true,
             "updatedAt" = NOW()`,
          id,
          userId,
          token,
          isPartnerApp ? 'android-partner' : platform === 'ios' ? 'ios' : 'android',
        );
        // Não inscreve mais no tópico geral: ele é de todas as ONGs e os avisos vão pelos aparelhos de cada usuário.
        return res.status(200).json({ message: 'Token registrado', ok: true });
      } catch (error: any) {
        return res.status(error?.status || 500).json({
          error: error?.message || 'Erro ao registrar token',
        });
      }
    }

    // Public stats endpoint (for mobile app)
    if (path === '/api/stats' && method === 'GET') {
      console.log('📊 Public stats request');
      const db = getPrisma();
      if (db) {
        try {
          const [totalAdoptions, totalAnimals, totalDonations, activePartners] = await Promise.all([
            db.adoption.count({ where: { status: 'COMPLETED' } }).catch((e) => { console.error('Error counting adoptions:', e); return 0; }),
            db.animal.count({ where: { isActive: true, isAdopted: false } }).catch((e) => { console.error('Error counting animals:', e); return 0; }),
            db.donation.aggregate({ 
              where: { status: 'APPROVED' },
              _sum: { amount: true } 
            }).catch((e) => { console.error('Error summing donations:', e); return { _sum: { amount: 0 } }; }),
            db.partner.count({ where: { isActive: true } }).catch((e) => { console.error('Error counting partners:', e); return 0; })
          ]);
          const donationTotal = totalDonations?._sum?.amount ? parseFloat(totalDonations._sum.amount.toString()) : 0;
          const response = {
            stats: {
              totalAdoptions: totalAdoptions || 0,
              totalAnimals: totalAnimals || 0,
              totalDonations: donationTotal || 0,
              totalPartners: activePartners || 0,
            }
          };
          console.log('✅ Public stats response:', response);
          return res.status(200).json(response);
        } catch (error: any) {
          console.error('❌ Public stats error:', error);
          return res.status(200).json({
            stats: {
              totalAdoptions: 0,
              totalAnimals: 0,
              totalDonations: 0,
              totalPartners: 0,
            }
          });
        }
      }
      console.log('⚠️ Public stats: No database');
      return res.status(200).json({
        stats: {
          totalAdoptions: 0,
          totalAnimals: 0,
          totalDonations: 0,
          totalPartners: 0,
        }
      });
    }

    // Admin dashboard
    if (path === '/api/admin/dashboard' && method === 'GET') {
      console.log('📊 Dashboard request');
      const db = getPrisma();
      if (db) {
        try {
          const now = new Date();
          const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
          const [
            totalUsers,
            activeMembers,
            activePartners,
            totalAdoptions,
            totalAnimals,
            totalDonations,
            qrScans,
            monthlyPayments,
            recentPartners,
          ] = await Promise.all([
            db.user.count().catch(() => 0),
            db.membership.count({
              where: { status: 'ACTIVE', endDate: { gte: now } },
            }).catch(() => 0),
            db.partner.count({ where: { isActive: true } }).catch(() => 0),
            db.adoption.count({ where: { status: 'COMPLETED' } }).catch(() => 0),
            db.animal.count({ where: { isActive: true, isAdopted: false } }).catch(() => 0),
            db.donation.aggregate({ _sum: { amount: true } }).catch(() => ({ _sum: { amount: 0 } })),
            db.partnerValidation.count().catch(() => 0),
            db.payment.aggregate({
              where: { status: 'APPROVED', type: 'MEMBERSHIP', paidAt: { gte: monthStart } },
              _sum: { amount: true },
            }).catch(() => ({ _sum: { amount: 0 } })),
            db.partner.findMany({
              orderBy: { createdAt: 'desc' },
              take: 5,
              include: { discounts: { take: 1 } },
            }).catch(() => []),
          ]);
          const donationTotal = totalDonations?._sum?.amount ? parseFloat(totalDonations._sum.amount.toString()) : 0;
          const monthlyRevenue = monthlyPayments?._sum?.amount ? parseFloat(monthlyPayments._sum.amount.toString()) : 0;
          const response = {
            stats: {
              totalMembers: activeMembers,
              totalUsers,
              activePartners,
              totalAdoptions,
              discountsUsed: qrScans,
              qrCodesScanned: qrScans,
              totalAnimals: totalAnimals || 0,
              totalPartners: activePartners || 0,
              totalDonations: donationTotal || 0,
              monthlyRevenue,
            },
            recentCompanies: (recentPartners || []).map((p: any) => ({
              id: p.id,
              name: p.name,
              status: p.isActive ? 'active' : 'inactive',
              discount: p.discounts?.[0]?.percentage ? `${p.discounts[0].percentage}%` : 'N/A',
              location: p.city || p.address || '—',
              createdAt: p.createdAt,
            })),
          };
          console.log('✅ Dashboard response:', response);
          return res.status(200).json(response);
        } catch (error: any) {
          console.error('❌ Dashboard error:', error);
          return res.status(200).json({
            stats: {
              totalMembers: 0,
              activePartners: 0,
              totalAdoptions: 0,
              monthlyRevenue: 0
            }
          });
        }
      }
      console.log('⚠️ Dashboard: No database');
      return res.status(200).json({
        stats: {
          totalMembers: 0,
          activePartners: 0,
          totalAdoptions: 0,
          monthlyRevenue: 0
        }
      });
    }

    // Admin companies (partners) - GET all
    if (path === '/api/admin/companies' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(200).json({ companies: [], total: 0, error: 'Database not configured' });
      try {
        // Garante as colunas novas antes de qualquer leitura (evita a tela vazia por coluna ausente)
        await ensurePartnerPortalSchema(db);
        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT p.*,
                  (SELECT COUNT(*)::int FROM partner_accounts a WHERE a."partnerId" = p.id) AS "accessCount",
                  (SELECT COUNT(*)::int FROM partner_discounts d
                    WHERE d."partnerId" = p.id AND d."archivedAt" IS NULL AND d."isActive" = true
                      AND d."validFrom" <= NOW() AND (d."validUntil" IS NULL OR d."validUntil" >= NOW())) AS "activeDiscounts",
                  (SELECT row_to_json(d) FROM partner_discounts d
                    WHERE d."partnerId" = p.id AND d."archivedAt" IS NULL AND d."isActive" = true
                      AND d."validFrom" <= NOW() AND (d."validUntil" IS NULL OR d."validUntil" >= NOW())
                    ORDER BY d."createdAt" DESC LIMIT 1) AS "topDiscount"
             FROM partners p ORDER BY p."createdAt" DESC LIMIT 500`
        );
        const companies = rows.map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          status: p.isActive ? 'active' : 'inactive',
          isActive: p.isActive,
          discount: p.topDiscount ? describePromo(p.topDiscount).badge : 'N/A',
          activeDiscounts: p.activeDiscounts,
          accessCount: p.accessCount,
          location: [p.city, p.state].filter(Boolean).join('/') || p.address,
          address: p.address,
          city: p.city,
          state: p.state,
          zipCode: p.zipCode,
          email: p.email,
          phone: p.phone,
          website: p.website,
          logo: p.logo,
          description: p.description,
          hours: p.hours || null,
          latitude: p.latitude,
          longitude: p.longitude,
          createdAt: p.createdAt,
        }));
        return res.status(200).json({ companies, total: companies.length });
      } catch (error: any) {
        console.error('❌ Erro ao listar empresas:', error);
        return res.status(500).json({ error: 'Erro ao carregar as empresas. Tente de novo em instantes.', detail: error?.message });
      }
    }

    // Admin companies - POST (create)
    if (path === '/api/admin/companies' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        await ensurePartnerPortalSchema(db);
        const parsed = parseCompanyInput(body, true);
        if (parsed.error) return res.status(400).json({ error: parsed.error, field: parsed.field });
        const id = require('crypto').randomUUID();
        const d = parsed.data;
        await db.$executeRawUnsafe(
          `INSERT INTO partners (id, name, description, category, email, phone, website, logo, address,
             latitude, longitude, city, state, "zipCode", hours, "isActive", "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW(),NOW())`,
          id, d.name, d.description ?? null, d.category, d.email ?? null, d.phone ?? null, d.website ?? null,
          d.logo ?? null, d.address, d.latitude ?? null, d.longitude ?? null, d.city, d.state, d.zipCode,
          d.hours ?? null, d.isActive ?? true,
        );
        try {
          await refreshPartnerCoords(db, id, { addressChanged: false, coordsGiven: d.latitude != null && d.longitude != null });
        } catch (e) {
          console.warn('⚠️ Geocodificação falhou:', e);
        }
        // Opcional: já cria o acesso do responsável ao App Parceiros (e manda o e-mail)
        let access: any = null;
        let accessError: string | null = null;
        const ownerEmail = String(body?.ownerEmail || '').trim();
        if (ownerEmail) {
          try {
            let adminId = 'admin';
            try { adminId = decodeAuthUser(req).userId; } catch { /* token demo */ }
            access = await createPartnerAccess(db, {
              partnerId: id, email: ownerEmail, name: String(body?.ownerName || '').trim() || undefined,
              role: 'OWNER', createdById: adminId,
            });
          } catch (e: any) {
            accessError = e?.message || 'Não foi possível criar o acesso';
          }
        }
        const rows: any[] = await db.$queryRawUnsafe(`SELECT * FROM partners WHERE id = $1`, id);
        return res.status(201).json({ message: 'Empresa cadastrada com sucesso', company: rows[0], access, accessError });
      } catch (error: any) {
        console.error('❌ Erro ao criar empresa:', error);
        return res.status(500).json({ error: 'Não foi possível cadastrar a empresa.', detail: error?.message });
      }
    }

    // Admin companies - PATCH approve (check BEFORE generic routes)
    if ((path.includes('/api/admin/companies/') || path.includes('/admin/companies/')) && path.endsWith('/approve') && method === 'PATCH') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/companies\/([^\/]+)\/approve$/);
        if (!match) match = path.match(/\/admin\/companies\/([^\/]+)\/approve$/);
        const companyId = match?.[1];
        if (!companyId) {
          return res.status(400).json({ error: 'ID da empresa é obrigatório' });
        }
        const partner = await db.partner.update({
          where: { id: companyId },
          data: { isActive: true }
        });
        return res.status(200).json({ message: 'Empresa aprovada com sucesso', company: partner });
      } catch (error: any) {
        console.error('❌ Erro ao aprovar empresa:', error);
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Empresa não encontrada' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao aprovar empresa' });
      }
    }

    // Admin companies - PATCH reject (check BEFORE generic routes)
    if ((path.includes('/api/admin/companies/') || path.includes('/admin/companies/')) && path.endsWith('/reject') && method === 'PATCH') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/companies\/([^\/]+)\/reject$/);
        if (!match) match = path.match(/\/admin\/companies\/([^\/]+)\/reject$/);
        const companyId = match?.[1];
        if (!companyId) {
          return res.status(400).json({ error: 'ID da empresa é obrigatório' });
        }
        const partner = await db.partner.update({
          where: { id: companyId },
          data: { isActive: false }
        });
        return res.status(200).json({ message: 'Empresa rejeitada com sucesso', company: partner });
      } catch (error: any) {
        console.error('❌ Erro ao rejeitar empresa:', error);
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Empresa não encontrada' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao rejeitar empresa' });
      }
    }

    // Admin companies - PUT (update by ID)
    if ((path.startsWith('/api/admin/companies/') || path.match(/^\/api\/admin\/companies\/[^\/]+$/)) && method === 'PUT') {
      console.log('🔧 PUT /api/admin/companies/:id detected');
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        // Try multiple regex patterns to extract ID
        let match = path.match(/\/api\/admin\/companies\/([^\/]+)$/);
        if (!match) {
          match = path.match(/\/admin\/companies\/([^\/]+)$/);
        }
        if (!match) {
          match = path.match(/\/companies\/([^\/]+)$/);
        }
        
        const companyId = match?.[1];
        console.log(`🔍 Extracted company ID: ${companyId} from path: ${path}`);
        
        if (!companyId) {
          return res.status(400).json({ error: 'ID da empresa é obrigatório', path, match });
        }
        const parsed = parseCompanyInput(body, false);
        if (parsed.error) return res.status(400).json({ error: parsed.error, field: parsed.field });
        const updateData: any = parsed.data;
        if (!Object.keys(updateData).length) return res.status(400).json({ error: 'Nada para atualizar' });
        const keys = Object.keys(updateData);
        const sets = keys.map((k, i) => `"${k}" = $${i + 1}`).join(', ');
        const updated: any[] = await db.$queryRawUnsafe(
          `UPDATE partners SET ${sets}, "updatedAt" = NOW() WHERE id = $${keys.length + 1} RETURNING *`,
          ...keys.map((k) => updateData[k]),
          companyId,
        );
        let partner = updated?.[0];
        if (!partner) return res.status(404).json({ error: 'Empresa não encontrada' });
        try {
          await ensurePartnerPortalSchema(db);
          await refreshPartnerCoords(db, partner.id, {
            addressChanged: ['address', 'city', 'state', 'zipCode'].some((k) => k in updateData),
            coordsGiven: 'latitude' in updateData && 'longitude' in updateData && updateData.latitude != null,
          });
          partner = (await db.$queryRawUnsafe(`SELECT * FROM partners WHERE id = $1`, partner.id))[0] || partner;
        } catch (e) {
          console.warn('⚠️ Geocodificação falhou:', e);
        }
        console.log('✅ Company updated successfully:', partner.id);
        return res.status(200).json({ message: 'Empresa atualizada com sucesso', company: partner });
      } catch (error: any) {
        console.error('❌ Erro ao atualizar empresa:', error);
        console.error('❌ Error details:', { message: error?.message, code: error?.code, path });
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Empresa não encontrada' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao atualizar empresa' });
      }
    }

    // Admin companies - DELETE
    if ((path.startsWith('/api/admin/companies/') || path.match(/^\/api\/admin\/companies\/[^\/]+$/)) && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/companies\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/companies\/([^\/]+)$/);
        const companyId = match?.[1];
        if (!companyId) {
          return res.status(400).json({ error: 'ID da empresa é obrigatório' });
        }
        await db.partner.delete({
          where: { id: companyId }
        });
        return res.status(200).json({ message: 'Empresa deletada com sucesso' });
      } catch (error: any) {
        console.error('❌ Erro ao deletar empresa:', error);
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Empresa não encontrada' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao deletar empresa' });
      }
    }

    // Admin members - GET all
    if (path === '/api/admin/members' && method === 'GET') {
      const db = getPrisma();
      if (db) {
        const members = await db.user.findMany({
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: {
            id: true,
            email: true,
            name: true,
            phone: true,
            avatar: true,
            role: true,
            cpf: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
          }
        });
        // Só gente da ONG atual (mesmo com a separação de dados desligada) e o tipo de acesso dos administradores
        let extra: any[] = [];
        try {
          extra = await runAsSystem(() => db.$queryRawUnsafe(
            `SELECT id, COALESCE("orgId", 'org_liga') AS "orgId", "adminScope" FROM users WHERE id = ANY($1::text[])`,
            members.map((m: any) => m.id)));
        } catch { extra = []; }
        const byId = new Map(extra.map((r: any) => [r.id, r]));
        const org = currentOrgId();
        const list = members
          .filter((m: any) => !byId.size || (byId.get(m.id)?.orgId || 'org_liga') === org)
          .map((m: any) => ({ ...m, adminScope: String(m.role).toUpperCase() === 'ADMIN' ? normalizeScope(byId.get(m.id)?.adminScope) : null }));
        return res.status(200).json({ members: list, total: list.length, adminScopes: ADMIN_SCOPES.map((k) => ({ key: k, label: SCOPE_LABELS[k] })) });
      }
      return res.status(200).json({ members: [], total: 0 });
    }

    // Admin members - POST (create). A pessoa define a própria senha pelo "Esqueci a senha".
    if (path === '/api/admin/members' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const name = String(body?.name || '').trim();
        const email = String(body?.email || '').trim().toLowerCase();
        const phone = String(body?.phone || '').trim() || null;
        const cpfDigits = String(body?.cpf || '').replace(/\D/g, '');
        const role = String(body?.role || 'MEMBER').toUpperCase();
        if (name.length < 3) return res.status(400).json({ error: 'Informe o nome completo', field: 'name' });
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido', field: 'email' });
        if (cpfDigits && !isValidCpf(cpfDigits)) return res.status(400).json({ error: 'CPF inválido', field: 'cpf' });
        if (!['MEMBER', 'VOLUNTEER', 'PARTNER', 'ADMIN'].includes(role)) return res.status(400).json({ error: 'Perfil inválido', field: 'role' });
        const accNew: AdminAccess | null = (req as any).__adminAccess || null;
        if (role === 'ADMIN' && accNew && !canManageAdmins(accNew.isPlatform, accNew.scope)) {
          return res.status(403).json({ error: 'Só o Gestor da ONG cadastra administradores', field: 'role' });
        }
        if (role === 'ADMIN' && body?.adminScope && !isValidScope(body.adminScope)) {
          return res.status(400).json({ error: 'Tipo de acesso inválido', field: 'adminScope' });
        }
        const newAdminScope = role === 'ADMIN' ? normalizeScope(body?.adminScope) : null;

        const dup: any[] = await db.$queryRawUnsafe(
          `SELECT lower(email) = $1 AS "sameEmail" FROM users WHERE lower(email) = $1 OR ($2::text IS NOT NULL AND cpf = $2) LIMIT 1`,
          email, cpfDigits || null,
        );
        if (dup[0]) {
          return res.status(409).json(dup[0].sameEmail
            ? { error: 'Já existe um usuário com este e-mail', field: 'email' }
            : { error: 'Já existe um usuário com este CPF', field: 'cpf' });
        }
        const crypto = require('crypto');
        const id = crypto.randomUUID();
        // Senha aleatória inutilizável até a pessoa criar a dela
        const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
        await db.$executeRawUnsafe(
          `INSERT INTO users (id, email, password, name, phone, cpf, role, "isActive", "orgId", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7::"UserRole", $8, $9, NOW(), NOW())`,
          id, email, unusable, name, phone, cpfDigits || null, role, body?.isActive !== false, currentOrgId(),
        );
        if (newAdminScope) await db.$executeRawUnsafe(`UPDATE users SET "adminScope" = $2 WHERE id = $1`, id, newAdminScope).catch(() => null);
        let emailSent = false;
        if (body?.sendInvite !== false && isEmailDeliveryConfigured()) {
          const ong = await currentOrgNames(db);
          const r = await sendEmail({
            to: email,
            subject: `Seu acesso ao SóciONG — ${ong.name}`,
            text: `Olá, ${name}!\n\nA ${ong.legal} criou sua conta no app SóciONG com este e-mail.\nPara entrar, abra o app SóciONG, toque em "Esqueci minha senha" e informe este e-mail: você vai receber um código para criar sua senha.`,
            html: `<p>Olá, ${name.replace(/[<>&"]/g, '')}!</p><p>A <strong>${ong.legal.replace(/[<>&"]/g, '')}</strong> criou sua conta no app <strong>SóciONG</strong> com este e-mail.</p><p>Para entrar, abra o app SóciONG, toque em <strong>Esqueci minha senha</strong> e informe este e-mail: você vai receber um código para criar sua senha.</p>`,
          });
          emailSent = r.ok;
          if (!r.ok) console.warn('⚠️ Convite de novo usuário não enviado:', r.error);
        }
        // Código de primeiro acesso (vale 72 h): funciona mesmo se o e-mail não chegar
        const access = await issueManualAccessCode(db, email, 'ADMIN');
        return res.status(201).json({
          message: 'Usuário cadastrado',
          member: { id, name, email, phone, role, adminScope: newAdminScope, isActive: body?.isActive !== false },
          emailSent,
          accessCode: access.code,
          accessCodeExpiresAt: access.expiresAt,
          shareMessage: accessCodeMessage({ name, email, code: access.code, app: role === 'PARTNER' ? 'partner' : 'member' }),
        });
      } catch (error: any) {
        console.error('❌ Erro ao cadastrar usuário:', error);
        return res.status(500).json({ error: 'Não foi possível cadastrar o usuário.', detail: error?.message });
      }
    }

    // Admin: gera código de acesso para o usuário criar/redefinir a senha sem depender de e-mail
    if (path.match(/^\/api\/admin\/members\/[^/]+\/access-code$/) && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const id = path.split('/')[4];
        const rows: any[] = await db.$queryRawUnsafe(`SELECT email, name, role::text AS role FROM users WHERE id = $1`, id);
        const u = rows?.[0];
        if (!u) return res.status(404).json({ error: 'Usuário não encontrado' });
        const c = await issueManualAccessCode(db, u.email, 'ADMIN');
        const partnerRows: any[] = await db.$queryRawUnsafe(
          `SELECT p.name FROM partner_accounts a JOIN partners p ON p.id = a."partnerId" WHERE a."userId" = $1 LIMIT 1`, id,
        ).catch(() => []);
        const app = partnerRows[0] || u.role === 'PARTNER' ? 'partner' : 'member';
        return res.status(200).json({
          email: u.email,
          accessCode: c.code,
          accessCodeExpiresAt: c.expiresAt,
          shareMessage: accessCodeMessage({ name: u.name, email: u.email, code: c.code, app, partnerName: partnerRows[0]?.name }),
        });
      } catch (error: any) {
        console.error('❌ Erro ao gerar código de acesso:', error);
        return res.status(500).json({ error: 'Não foi possível gerar o código.' });
      }
    }

    // Admin members - PUT (update by ID)
    if ((path.startsWith('/api/admin/members/') || path.match(/^\/api\/admin\/members\/[^\/]+$/)) && method === 'PUT') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/members\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/members\/([^\/]+)$/);
        const memberId = match?.[1];
        if (!memberId) {
          return res.status(400).json({ error: 'ID do membro é obrigatório' });
        }
        const { name, email, phone, role, status, cpf } = body;
        
        const updateData: any = {};
        if (name) updateData.name = String(name).trim();
        if (email) {
          const e = String(email).trim().toLowerCase();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: 'E-mail inválido', field: 'email' });
          updateData.email = e;
        }
        if (phone !== undefined) updateData.phone = phone || null;
        if (cpf !== undefined) {
          const c = String(cpf || '').replace(/\D/g, '');
          if (c && !isValidCpf(c)) return res.status(400).json({ error: 'CPF inválido', field: 'cpf' });
          updateData.cpf = c || null;
        }
        // Mexer em administrador (ou promover alguém a administrador) é só do Gestor ou da plataforma
        const accUpd: AdminAccess | null = (req as any).__adminAccess || null;
        const target: any[] = await runAsSystem(() => db.$queryRawUnsafe(
          `SELECT role::text AS role, COALESCE("orgId", 'org_liga') AS "orgId" FROM users WHERE id = $1`, memberId));
        if (!target[0] || (accUpd && !accUpd.isPlatform && target[0].orgId !== accUpd.orgId)) {
          return res.status(404).json({ error: 'Membro não encontrado' });
        }
        const touchesAdmin = String(target[0].role).toUpperCase() === 'ADMIN' || String(role || '').toUpperCase() === 'ADMIN' || body?.adminScope !== undefined;
        if (touchesAdmin && accUpd && !canManageAdmins(accUpd.isPlatform, accUpd.scope)) {
          return res.status(403).json({ error: 'Só o Gestor da ONG altera administradores' });
        }
        if (accUpd && accUpd.userId === memberId && role && String(role).toUpperCase() !== 'ADMIN') {
          return res.status(400).json({ error: 'Você não pode tirar o seu próprio acesso de administrador', field: 'role' });
        }
        if (body?.adminScope && !isValidScope(body.adminScope)) return res.status(400).json({ error: 'Tipo de acesso inválido', field: 'adminScope' });
        if (role) {
          if (!['MEMBER', 'VOLUNTEER', 'PARTNER', 'ADMIN'].includes(String(role).toUpperCase())) return res.status(400).json({ error: 'Perfil inválido', field: 'role' });
          updateData.role = String(role).toUpperCase();
        }
        if (body?.isActive !== undefined) updateData.isActive = !!body.isActive;
        // Map status to isActive
        if (status !== undefined) {
          updateData.isActive = status === 'active' || status === true;
        }
        // Note: points field doesn't exist in User model, so we ignore it
        
        const member = await db.user.update({
          where: { id: memberId },
          data: updateData
        });
        const finalRole = String(updateData.role || target[0].role).toUpperCase();
        if (finalRole !== 'ADMIN') {
          await db.$executeRawUnsafe(`UPDATE users SET "adminScope" = NULL WHERE id = $1`, memberId).catch(() => null);
        } else if (body?.adminScope !== undefined || String(target[0].role).toUpperCase() !== 'ADMIN') {
          await db.$executeRawUnsafe(`UPDATE users SET "adminScope" = $2 WHERE id = $1`, memberId, normalizeScope(body?.adminScope)).catch(() => null);
        }
        adminScopeCache.delete(memberId);
        if (updateData.isActive === false || (updateData.role && String(updateData.role) !== String(target[0].role).toUpperCase())) {
          await revokeUserSessions(db, memberId);
        } else {
          forgetSession(memberId);
        }
        return res.status(200).json({ message: 'Membro atualizado com sucesso', member });
      } catch (error: any) {
        console.error('❌ Erro ao atualizar membro:', error);
        if (error?.code === 'P2002') {
          return res.status(409).json({ error: 'E-mail ou CPF já usado por outro usuário' });
        }
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Membro não encontrado' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao atualizar membro' });
      }
    }

    // Admin members - DELETE
    if ((path.startsWith('/api/admin/members/') || path.match(/^\/api\/admin\/members\/[^\/]+$/)) && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/members\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/members\/([^\/]+)$/);
        const memberId = match?.[1];
        if (!memberId) {
          return res.status(400).json({ error: 'ID do membro é obrigatório' });
        }
        await db.user.delete({
          where: { id: memberId }
        });
        return res.status(200).json({ message: 'Membro deletado com sucesso' });
      } catch (error: any) {
        console.error('❌ Erro ao deletar membro:', error);
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Membro não encontrado' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao deletar membro' });
      }
    }

    // Auth - Login
    // Renova a sessão do app: aceita o token atual (mesmo vencido há até 60 dias, se a assinatura
    // for nossa e a conta continuar ativa) e devolve um novo, com os dados atualizados da conta.
    if (path === '/api/auth/refresh' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      const raw = extractBearerToken(req);
      if (!raw) return res.status(401).json({ error: 'Token de autenticação necessário', code: 'NO_TOKEN' });
      let decoded: any;
      try {
        decoded = jwt.verify(raw, JWT_SECRET, { ignoreExpiration: true });
      } catch {
        return res.status(401).json({ error: 'Sessão inválida. Faça login novamente.', code: 'INVALID_TOKEN' });
      }
      const userId = decoded?.userId || decoded?.id;
      const expMs = Number(decoded?.exp || 0) * 1000;
      if (!userId || !expMs || Date.now() - expMs > REFRESH_GRACE_MS) {
        return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.', code: 'SESSION_EXPIRED' });
      }
      const rows: any[] = await db.$queryRawUnsafe(
        `SELECT id, email, name, phone, role, cpf, "isActive" FROM users WHERE id = $1 LIMIT 1`,
        userId,
      );
      const u = rows[0];
      if (!u || u.isActive === false) {
        return res.status(401).json({ error: 'Conta inativa. Fale com a sua ONG.', code: 'USER_INACTIVE' });
      }
      forgetSession(String(u.id));
      if (!(await sessionStillValid(db, String(u.id), Number(decoded?.iat || 0)))) {
        return res.status(401).json({ error: 'Sua sessão foi encerrada. Entre de novo.', code: 'SESSION_REVOKED' });
      }
      const cpf = u.cpf && String(u.cpf).trim() !== '' && u.cpf !== '00000000000' ? u.cpf : null;
      return res.status(200).json({
        token: generateToken({ userId: u.id, email: u.email, role: u.role, orgId: await userOrgId(db, u.id) }),
        user: { id: u.id, email: u.email, name: u.name, phone: u.phone, role: u.role, cpf },
      });
    }

    if (path === '/api/auth/login' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { email, password } = body;
        
        if (!email || !password) {
          return res.status(400).json({ error: 'Email e senha são obrigatórios' });
        }

        const ipLogin = clientIp(req);
        if (await loginBlocked(db, 'app', String(email), ipLogin)) {
          return res.status(429).json({ error: TOO_MANY_LOGINS, code: 'TOO_MANY_ATTEMPTS' });
        }

        // Find user (tentar buscar cpf se coluna existir)
        let user: any;
        try {
          user = await db.user.findUnique({
            where: { email },
            select: {
              id: true,
              email: true,
              password: true,
              name: true,
              phone: true,
              avatar: true,
              notificationsEnabled: true,
              locationEnabled: true,
              role: true,
              isActive: true,
              createdAt: true,
              updatedAt: true,
              cpf: true, // Tentar buscar CPF
            }
          });
        } catch (error: any) {
          // Se colunas não existirem, buscar sem elas
          if (error.message?.includes('cpf') || error.message?.includes('notificationsEnabled') || error.message?.includes('locationEnabled') || error.code === 'P2021') {
            console.warn('⚠️ Algumas colunas não existem ainda, buscando usuário sem elas');
            user = await db.user.findUnique({
              where: { email },
              select: {
                id: true,
                email: true,
                password: true,
                name: true,
                phone: true,
                avatar: true,
                role: true,
                isActive: true,
                createdAt: true,
                updatedAt: true,
              }
            });
            if (user) {
              (user as any).cpf = null;
              (user as any).notificationsEnabled = true; // Default
              (user as any).locationEnabled = true; // Default
            }
          } else {
            throw error;
          }
        }

        if (!user) {
          await noteLoginFail(db, 'app', String(email), ipLogin);
          return res.status(401).json({ error: 'Credenciais inválidas' });
        }

        // Check if password is hashed (bcrypt hashes start with $2a$, $2b$, or $2y$)
        const isPasswordHashed = user.password.startsWith('$2a$') || 
                                 user.password.startsWith('$2b$') || 
                                 user.password.startsWith('$2y$');

        let isPasswordValid = false;

        if (isPasswordHashed) {
          // Password is hashed, use bcrypt.compare
          isPasswordValid = await bcrypt.compare(password, user.password);
        } else {
          // Senha sem criptografia não é mais aceita (em produção já não existe nenhuma): quem tiver
          // uma assim usa "Esqueci minha senha".
          isPasswordValid = false;
        }

        if (!isPasswordValid) {
          await noteLoginFail(db, 'app', String(email), ipLogin);
          return res.status(401).json({ error: 'Credenciais inválidas' });
        }
        await clearLoginFails(db, 'app', String(email));

        // Check if user is active
        if (!user.isActive) {
          return res.status(401).json({ error: 'Usuário inativo' });
        }

        // Generate JWT
        const token = generateToken({
          userId: user.id,
          email: user.email,
          role: user.role,
          orgId: await userOrgId(db, user.id),
        });

        console.log('✅ Login successful:', user.id);

        // Preparar dados do usuário para retorno
        const userData: any = {
          id: user.id,
          email: user.email,
          name: user.name,
          phone: user.phone,
          role: user.role
        };
        
        // Adicionar CPF se existir e for válido (não pode ser zeros ou vazio)
        if ('cpf' in user && user.cpf && user.cpf.trim() !== '' && user.cpf !== '00000000000') {
          userData.cpf = user.cpf;
        } else {
          userData.cpf = null;
        }

        return res.status(200).json({
          message: 'Login realizado com sucesso',
          user: userData,
          token
        });
      } catch (error: any) {
        console.error('❌ Login error:', error);
        return res.status(500).json({ error: 'Erro interno do servidor' });
      }
    }

    // Auth - Register
    if (path === '/api/auth/register' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { email, name, phone, password, cpf } = body;
        
        // Validações obrigatórias
        if (!email || !name || !password) {
          return res.status(400).json({ error: 'Email, nome e senha são obrigatórios' });
        }

        // CPF obrigatório e válido (dígitos verificadores): uma conta por pessoa
        const cpfCheck = checkCpf(cpf);
        if (!cpfCheck.ok) {
          return res.status(400).json({ error: cpfCheck.error, field: 'cpf', code: cpfCheck.code });
        }
        const cpfClean = cpfCheck.digits;
        if (await cpfInUse(db, cpfClean)) {
          return res.status(400).json({
            error: 'Este CPF já tem uma conta. Entre com o seu e-mail ou use "Esqueci minha senha".',
            field: 'cpf',
            code: 'CPF_TAKEN',
          });
        }
        const emailTaken: any[] = await db.$queryRawUnsafe(`SELECT 1 FROM users WHERE lower(email) = lower($1) LIMIT 1`, String(email).trim());
        if (emailTaken[0]) {
          return res.status(400).json({ error: 'Já existe uma conta com este e-mail. Entre ou recupere a senha.', field: 'email', code: 'EMAIL_TAKEN' });
        }

        console.log('📝 Register attempt');

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 12);

        

        // Gerar ID único (usando cuid ou uuid)
        const userId = require('crypto').randomUUID();

        // Criar usuário usando SQL direto para ter controle total sobre as colunas
        // Isso evita que o Prisma tente usar colunas que não existem no banco
        try {
          // Verificar se coluna CPF existe antes de tentar inserir
          let cpfExists = false;
          
          if (cpfClean) {
            try {
              // Tentar verificar se a coluna CPF existe
              await db.$queryRaw`SELECT "cpf" FROM "users" LIMIT 1`;
              cpfExists = true;
              console.log('✅ Coluna CPF existe, será incluída na criação');
            } catch (cpfCheckError: any) {
              if (cpfCheckError.message?.includes('column') && cpfCheckError.message?.includes('does not exist')) {
                console.warn('⚠️ Coluna CPF não existe, criando usuário sem CPF');
                cpfExists = false;
              } else {
                throw cpfCheckError;
              }
            }
          }

          // Criar usuário usando SQL direto - apenas com colunas que existem
          // IMPORTANTE: role é um enum, precisa fazer cast
          if (cpfExists && cpfClean) {
            await db.$executeRaw`
              INSERT INTO "users" (
                "id", 
                "email", 
                "name", 
                "phone", 
                "password", 
                "role", 
                "isActive", 
                "createdAt", 
                "updatedAt",
                "cpf"
              ) VALUES (
                ${userId}, 
                ${email}, 
                ${name}, 
                ${phone || null}, 
                ${hashedPassword}, 
                ${'MEMBER'}::"UserRole", 
                ${true}, 
                NOW(), 
                NOW(),
                ${cpfClean}
              )
            `;
          } else {
            await db.$executeRaw`
              INSERT INTO "users" (
                "id", 
                "email", 
                "name", 
                "phone", 
                "password", 
                "role", 
                "isActive", 
                "createdAt", 
                "updatedAt"
              ) VALUES (
                ${userId}, 
                ${email}, 
                ${name}, 
                ${phone || null}, 
                ${hashedPassword}, 
                ${'MEMBER'}::"UserRole", 
                ${true}, 
                NOW(), 
                NOW()
              )
            `;
          }

          console.log('✅ Usuário criado com SQL direto:', userId);

          // Buscar o usuário criado usando Prisma (apenas campos que existem)
          const user = await db.user.findUnique({
            where: { id: userId },
            select: {
              id: true,
              email: true,
              name: true,
              phone: true,
              role: true,
              createdAt: true
            }
          });

          if (!user) {
            throw new Error('Usuário criado mas não foi possível recuperá-lo');
          }

          // Adicionar CPF na resposta se foi salvo
          (user as any).cpf = (cpfExists && cpfClean) ? cpfClean : null;
          
          return res.status(201).json({
            message: 'Usuário criado com sucesso',
            user,
            token: generateToken({
              userId: user.id,
              email: user.email,
              role: user.role,
              orgId: await userOrgId(db, user.id),
            })
          });

        } catch (error: any) {
          console.error('❌ Erro ao criar usuário com SQL direto:', error);
          console.error('❌ Detalhes do erro:', {
            code: error.code,
            message: error.message,
            meta: error.meta,
          });
          throw error;
        }
      } catch (error: any) {
        console.error('❌ Register error:', error);
        return res.status(500).json({ error: error?.message || 'Erro interno do servidor' });
      }
    }

    // Auth - Forgot password (código SOMENTE por e-mail — nunca na resposta)
    if (path === '/api/auth/forgot-password' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const email = (body?.email || '').toString().trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({ error: 'Informe um e-mail válido' });
        }

        // Sem e-mail configurado: bloqueia o fluxo (nunca devolver código no app)
        if (!isEmailDeliveryConfigured()) {
          console.error('❌ Recuperação de senha: SMTP/Resend não configurado');
          return res.status(503).json({
            error:
              'Não conseguimos enviar o e-mail agora. Peça um código de acesso à sua ONG (ou ao responsável da sua empresa) e toque em "Já tenho um código".',
            code: 'EMAIL_UNAVAILABLE',
            emailRequired: true,
          });
        }

        const genericMessage =
          'Se o e-mail estiver cadastrado, enviamos um código para redefinir a senha. Verifique sua caixa de entrada e o spam.';

        // Rate limit simples: no máximo 3 pedidos em 15 min por e-mail
        await ensureAccessCodeSchema(db);
        const recent: any[] = await db.$queryRawUnsafe(
          `SELECT COUNT(*)::int AS c FROM password_reset_tokens
           WHERE lower(email) = lower($1) AND "createdAt" > NOW() - INTERVAL '15 minutes'
             AND COALESCE(source, 'EMAIL') = 'EMAIL'`,
          email
        );
        if ((recent?.[0]?.c || 0) >= 3) {
          return res.status(429).json({
            error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
          });
        }

        const userRows: any[] = await db.$queryRawUnsafe(
          `SELECT id, email, "isActive" FROM users WHERE lower(email) = lower($1) LIMIT 1`,
          email,
        );
        const user = userRows?.[0];

        // Sempre a mesma resposta se o e-mail não existir (anti-enumeração)
        if (!user || !user.isActive) {
          return res.status(200).json({
            message: genericMessage,
            sent: true,
            expiresInMinutes: 15,
          });
        }

        // O código novo só substitui os anteriores se o e-mail for entregue:
        // assim um código gerado pelo admin continua valendo quando o e-mail falha.
        const issued = await createAccessCode(db, email, { ttlMinutes: 15, source: 'EMAIL' });
        const mail = await sendPasswordResetEmail(email, issued.code);
        if (!mail.ok) {
          await issued.discard();
          console.error('❌ Falha ao enviar e-mail de recuperação:', mail.error);
          return res.status(503).json({
            error:
              'Não conseguimos enviar o e-mail agora. Peça um código de acesso à sua ONG (ou ao responsável da sua empresa) e toque em "Já tenho um código".',
            code: 'EMAIL_UNAVAILABLE',
          });
        }
        await issued.supersedeOthers();

        console.log('📧 Código de recuperação enviado por e-mail');

        return res.status(200).json({
          message: genericMessage,
          sent: true,
          expiresInMinutes: 15,
          delivery: 'email',
        });
      } catch (error: any) {
        console.error('❌ Forgot password error:', error);
        return res.status(500).json({ error: 'Erro ao processar recuperação de senha' });
      }
    }

    // Auth - Reset password with code
    if (path === '/api/auth/reset-password' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const email = (body?.email || '').toString().trim().toLowerCase();
        const code = (body?.code || '').toString().trim();
        const newPassword = (body?.newPassword || body?.password || '').toString();

        if (!email || !code || !newPassword) {
          return res.status(400).json({
            error: 'E-mail, código e nova senha são obrigatórios',
          });
        }
        if (!/^\d{6}$/.test(code)) {
          return res.status(400).json({ error: 'Código inválido' });
        }
        if (newPassword.length < 6) {
          return res.status(400).json({ error: 'A senha deve ter pelo menos 6 caracteres' });
        }

        const check = await verifyAccessCode(db, email, code);
        if (!check.ok) {
          return res.status(400).json({
            error: check.attemptsLeft > 0
              ? `Código inválido. Você ainda tem ${check.attemptsLeft} tentativa(s).`
              : 'Código inválido ou expirado. Peça um código novo.',
            code: 'INVALID_CODE',
          });
        }

        const users: Array<{ id: string }> = await db.$queryRawUnsafe(
          `SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1`,
          email
        );
        const user = users?.[0];
        if (!user) {
          return res.status(400).json({ error: 'Código inválido ou expirado' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 12);
        await db.$executeRawUnsafe(
          `UPDATE users SET password = $1, "updatedAt" = NOW() WHERE id = $2`,
          hashedPassword,
          user.id
        );
        // Senha nova: quem estava logado com a antiga (outro celular, alguém que pegou a senha) sai
        await revokeUserSessions(db, user.id);
        await clearLoginFails(db, 'app', String(email));

        // Invalida este e quaisquer outros códigos pendentes do e-mail
        await db.$executeRawUnsafe(
          `UPDATE password_reset_tokens SET "usedAt" = NOW() WHERE lower(email) = lower($1) AND "usedAt" IS NULL`,
          email
        );

        return res.status(200).json({
          message: 'Senha redefinida com sucesso. Faça login com a nova senha.',
        });
      } catch (error: any) {
        console.error('❌ Reset password error:', error);
        return res.status(500).json({
          error: 'Erro ao redefinir senha',
        });
      }
    }

    // Despachante das notificações pagas agendadas. Público e idempotente: só envia o que já
    // foi aprovado e cujo horário chegou (chamado pelo GitHub Actions a cada 10 min).
    if (path === '/api/cron/partner-push' && (method === 'GET' || method === 'POST')) {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const r = await dispatchDuePushCampaigns(db, 5);
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ ok: true, due: r.due, sent: r.sent.length, at: new Date().toISOString() });
      } catch (error: any) {
        console.error('❌ Despachante de notificações:', error);
        return res.status(500).json({ ok: false, error: error?.message });
      }
    }

    // Partners - GET all (public, only active)
    if (path === '/api/partners' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(200).json({ partners: [] });
      }
      try {
        await ensurePartnerPortalSchema(db);
        // Se havia notificação agendada vencida (agendador atrasado), envia agora.
        // Roda ao mesmo tempo que a busca dos parceiros (não depende dela); a resposta espera os dois.
        const pushJob = dispatchDuePushCampaigns(db, 2).catch((e: any) => {
          console.warn('⚠️ Despacho de notificações agendadas falhou:', e);
        });
        // Empresas sem coordenadas ganham localização aos poucos (distância no app do membro)
        try {
          await backfillPartnerCoords(db, 2);
        } catch (e) {
          console.warn('⚠️ Geocodificação das empresas falhou:', e);
        }
        const partners: any[] = await db.$queryRawUnsafe(
          `SELECT id, name, category, description, address, phone, email, website, latitude, longitude,
                  city, state, "zipCode", hours, logo
             FROM partners WHERE "isActive" = true ORDER BY name ASC`,
        );

        // Promoções vigentes e notas de cada parceiro: as duas buscas ao mesmo tempo
        const ids = partners.map((p: any) => p.id);
        // Logado (opcional): cada promoção diz se o associado ainda pode usar ("Você já usou")
        let viewerId: string | null = null;
        if (extractBearerToken(req)) {
          try {
            viewerId = decodeAuthUser(req).userId;
          } catch {
            viewerId = null;
          }
        }
        const [discountsRes, ratingsRes] = await Promise.allSettled([
          // Esgotadas somem da vitrine do associado
          listCurrentDiscounts(db, ids, { hideSoldOut: true, viewerId }).then((list) => annotateWithUsage(db, list, viewerId)),
          partnerRatings(db, ids),
        ]);
        let discountsByPartner: Record<string, any[]> = {};
        if (discountsRes.status === 'fulfilled') {
          for (const d of discountsRes.value) (discountsByPartner[d.partnerId] ||= []).push(d);
        } else {
          console.warn('⚠️ Não foi possível carregar as promoções dos parceiros:', discountsRes.reason);
        }
        let ratings: Record<string, { rating: number; count: number }> = {};
        if (ratingsRes.status === 'fulfilled') ratings = ratingsRes.value;
        else console.warn('⚠️ Não foi possível carregar as avaliações:', ratingsRes.reason);
        await pushJob;

        const coord = (v: any) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
        const formattedPartners = partners.map((p: any) => {
          const list = discountsByPartner[p.id] || [];
          return {
            id: p.id,
            name: p.name,
            category: p.category,
            description: p.description || 'Parceiro da Liga do Bem',
            address: p.address || `${p.city || ''}${p.state ? ` - ${p.state}` : ''}`.trim(),
            phone: p.phone,
            email: p.email,
            website: p.website || null,
            latitude: coord(p.latitude),
            longitude: coord(p.longitude),
            city: p.city,
            state: p.state,
            zipCode: p.zipCode,
            // Sem horário cadastrado → null (o app mostra "Horário não informado", sem inventar)
            hours: p.hours || null,
            logo: p.logo || null,
            /** Selo novo (todos os tipos de promoção). */
            badge: list[0]?.badge || null,
            /** Compatível com versões antigas do app (que acrescentam " OFF"): só % e R$ de desconto. */
            discount: list.find((d: any) => d.short)?.short || null,
            discounts: list,
            rating: ratings[p.id]?.rating ?? null,
            reviewCount: ratings[p.id]?.count || 0,
          };
        });

        return res.status(200).json({ partners: formattedPartners });
      } catch (error: any) {
        console.error('❌ Error loading partners:', error);
        return res.status(200).json({ partners: [] });
      }
    }

    // Validar desconto de parceiro com carteirinha ativa no período
    if (path.match(/^\/api\/partners\/[^/]+\/validate$/) && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) return res.status(401).json({ error: 'Token de autenticação necessário' });
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) throw new Error('no user');
        } catch {
          return res.status(401).json({ error: 'Token inválido' });
        }

        const partnerId = path.split('/')[3];
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const memberId = body.memberId;
        if (!partnerId || !memberId) {
          return res.status(400).json({ error: 'partnerId e memberId são obrigatórios' });
        }

        const partners: any[] = await db.$queryRawUnsafe(
          `SELECT id, name FROM partners WHERE id = $1 AND "isActive" = true LIMIT 1`,
          partnerId,
        );
        if (!partners?.[0]) return res.status(404).json({ error: 'Parceiro não encontrado' });

        const memberships: any[] = await db.$queryRawUnsafe(
          `SELECT id, "memberId", status, "endDate", "planCode", "planMonths"
           FROM memberships
           WHERE "memberId" = $1 AND "userId" = $2
           LIMIT 1`,
          memberId,
          userId,
        );
        const membership = memberships?.[0];
        if (!isMembershipCurrentlyActive(membership || {})) {
          return res.status(400).json({
            error: 'Carteirinha inválida, inativa ou vencida. A associação só vale após o pagamento de um plano de membro. Doações não ativam o cartão.',
            code: 'MEMBERSHIP_INACTIVE',
          });
        }

        try {
          await db.partnerValidation.create({
            data: {
              partnerId,
              userId,
              amount: 0,
              discountId: body.discountId || null,
            },
          });
        } catch (validationErr) {
          console.warn('⚠️ Não foi possível registrar o uso do desconto:', validationErr);
        }

        return res.status(200).json({
          message: 'Carteirinha válida para desconto',
          valid: true,
          membership: {
            memberId: membership.memberId,
            status: membership.status,
            endDate: membership.endDate,
            planCode: membership.planCode,
            planMonths: membership.planMonths,
          },
          partner: { id: partners[0].id, name: partners[0].name },
        });
      } catch (error: any) {
        console.error('❌ Erro ao validar desconto:', error);
        return res.status(500).json({ error: 'Erro ao validar carteirinha', detail: error?.message });
      }
    }

    // --- Admin Animals Endpoints ---
    // GET all animals (admin)
    if (path === '/api/admin/animals' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const animals = await db.animal.findMany({
          orderBy: { createdAt: 'desc' },
          include: {
            adoptions: {
              where: { status: 'PENDING' },
              take: 1
            }
          }
        });
        const enriched = animals.map((a: any) => {
          const resolved = resolveAnimalAge(a);
          return {
            ...a,
            age: resolved.ageMonths,
            ageMonths: resolved.ageMonths,
            ageLabel: resolved.ageLabel,
            birthDate: a.birthDate || null,
          };
        });
        return res.status(200).json({ animals: enriched, total: enriched.length });
      } catch (error: any) {
        console.error('❌ Erro ao listar animais:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao listar animais' });
      }
    }

    // POST create animal (admin)
    if (path === '/api/admin/animals' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { name, species, breed, age, birthDate, gender, size, description, image, isVaccinated, isCastrated, hasSpecialNeeds, specialNeeds, isActive } = body;
        if (!name || !species || !gender || !size) {
          return res.status(400).json({ error: 'Nome, espécie, gênero e porte são obrigatórios' });
        }

        let resolvedBirthDate: Date | null = null;
        let ageMonths: number | null = null;
        if (birthDate) {
          resolvedBirthDate = new Date(birthDate);
          ageMonths = ageMonthsFromBirthDate(resolvedBirthDate);
        } else if (age !== undefined && age !== null && age !== '') {
          ageMonths = parseInt(String(age), 10);
          if (!Number.isNaN(ageMonths)) {
            resolvedBirthDate = birthDateFromAgeMonths(ageMonths);
          } else {
            ageMonths = null;
          }
        }

        const animal = await db.animal.create({
          data: {
            name,
            species,
            breed: breed || null,
            age: ageMonths,
            birthDate: resolvedBirthDate,
            gender,
            size,
            description: description || null,
            image: image || null,
            isVaccinated: isVaccinated || false,
            isCastrated: isCastrated || false,
            hasSpecialNeeds: hasSpecialNeeds || false,
            specialNeeds: specialNeeds || null,
            isActive: isActive !== undefined ? isActive : true,
            isAdopted: false
          } as any
        });
        const resolved = resolveAnimalAge(animal as any);
        return res.status(201).json({
          message: 'Animal cadastrado com sucesso',
          animal: { ...animal, age: resolved.ageMonths, ageMonths: resolved.ageMonths, ageLabel: resolved.ageLabel },
        });
      } catch (error: any) {
        console.error('❌ Erro ao criar animal:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao criar animal' });
      }
    }

    // PUT update animal (admin)
    if ((path.startsWith('/api/admin/animals/') || path.match(/^\/api\/admin\/animals\/[^\/]+$/)) && method === 'PUT') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/animals\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/animals\/([^\/]+)$/);
        const animalId = match?.[1];
        if (!animalId) {
          return res.status(400).json({ error: 'ID do animal é obrigatório' });
        }
        const { name, species, breed, age, birthDate, gender, size, description, image, isVaccinated, isCastrated, hasSpecialNeeds, specialNeeds, isActive, isAdopted } = body;
        const existing: any = await db.animal.findUnique({ where: { id: animalId } });
        if (!existing) {
          return res.status(404).json({ error: 'Animal não encontrado' });
        }

        const updateData: any = {};
        if (name) updateData.name = name;
        if (species) updateData.species = species;
        if (breed !== undefined) updateData.breed = breed || null;
        if (gender) updateData.gender = gender;
        if (size) updateData.size = size;
        if (description !== undefined) updateData.description = description || null;
        if (image !== undefined) updateData.image = image || null;
        if (isVaccinated !== undefined) updateData.isVaccinated = isVaccinated;
        if (isCastrated !== undefined) updateData.isCastrated = isCastrated;
        if (hasSpecialNeeds !== undefined) updateData.hasSpecialNeeds = hasSpecialNeeds;
        if (specialNeeds !== undefined) updateData.specialNeeds = specialNeeds || null;
        if (isActive !== undefined) updateData.isActive = isActive;
        if (isAdopted !== undefined) updateData.isAdopted = isAdopted;

        // Idade: birthDate explícito OU correção da idade atual em meses
        if (birthDate !== undefined) {
          if (birthDate) {
            const bd = new Date(birthDate);
            updateData.birthDate = bd;
            updateData.age = ageMonthsFromBirthDate(bd);
          } else {
            updateData.birthDate = null;
            if (age !== undefined) updateData.age = age ? parseInt(String(age), 10) : null;
          }
        } else if (age !== undefined) {
          if (age === null || age === '') {
            updateData.age = null;
            updateData.birthDate = null;
          } else {
            const ageMonths = parseInt(String(age), 10);
            if (!Number.isNaN(ageMonths)) {
              const currentMonths = resolveAnimalAge(existing).ageMonths;
              if (!existing.birthDate) {
                // Primeira definição: ancora na data de cadastro
                updateData.age = ageMonths;
                updateData.birthDate = birthDateFromAgeMonths(ageMonths, existing.createdAt || new Date());
              } else if (currentMonths !== ageMonths) {
                // Correção explícita da idade atual
                updateData.age = ageMonths;
                updateData.birthDate = birthDateFromAgeMonths(ageMonths);
              }
              // Se a idade informada = idade atual calculada, não mexe no birthDate
            }
          }
        }

        const animal = await db.animal.update({
          where: { id: animalId },
          data: updateData
        });
        const resolved = resolveAnimalAge(animal as any);
        return res.status(200).json({
          message: 'Animal atualizado com sucesso',
          animal: { ...animal, age: resolved.ageMonths, ageMonths: resolved.ageMonths, ageLabel: resolved.ageLabel },
        });
      } catch (error: any) {
        console.error('❌ Erro ao atualizar animal:', error);
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Animal não encontrado' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao atualizar animal' });
      }
    }

    // DELETE animal (admin)
    if ((path.startsWith('/api/admin/animals/') || path.match(/^\/api\/admin\/animals\/[^\/]+$/)) && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/animals\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/animals\/([^\/]+)$/);
        const animalId = match?.[1];
        if (!animalId) {
          return res.status(400).json({ error: 'ID do animal é obrigatório' });
        }
        await db.animal.delete({ where: { id: animalId } });
        return res.status(200).json({ message: 'Animal deletado com sucesso' });
      } catch (error: any) {
        console.error('❌ Erro ao deletar animal:', error);
        if (error?.code === 'P2025') {
          return res.status(404).json({ error: 'Animal não encontrado' });
        }
        return res.status(500).json({ error: error?.message || 'Erro ao deletar animal' });
      }
    }

    // --- Public Animals Endpoint (for mobile app) ---
    if (path === '/api/animals' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(200).json({ animals: [] });
      }
      try {
        const animals = await db.animal.findMany({
          where: { 
            isActive: true,
            isAdopted: false
          },
          orderBy: { createdAt: 'desc' }
        });
        // Format for mobile app — idade sempre calculada a partir de birthDate
        const formattedAnimals = animals.map((a: any) => {
          const resolved = resolveAnimalAge(a);
          return {
          id: a.id,
          name: a.name,
          species: a.species === 'DOG' ? 'Cachorro' : a.species === 'CAT' ? 'Gato' : a.species === 'BIRD' ? 'Ave' : a.species === 'RABBIT' ? 'Coelho' : 'Outro',
          breed: a.breed || 'Vira-Lata',
          age: resolved.ageLabel,
          ageMonths: resolved.ageMonths,
          birthDate: a.birthDate || null,
          gender: a.gender === 'MALE' ? 'Macho' : 'Fêmea',
          size: a.size === 'SMALL' ? 'Pequeno' : a.size === 'MEDIUM' ? 'Médio' : 'Grande',
          photo: a.image || 'https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400',
          photos: a.image ? [a.image] : ['https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400'],
          vaccinated: a.isVaccinated,
          neutered: a.isCastrated,
          description: a.description || 'Este animal está procurando um lar cheio de amor!',
          color: 'Não informado', // Campo não existe no schema, mas pode ser adicionado depois
          rescueDate: a.createdAt.toISOString().split('T')[0],
          hasSpecialNeeds: a.hasSpecialNeeds || false,
          specialNeeds: a.specialNeeds || null
        };
        });
        return res.status(200).json({ animals: formattedAnimals, total: formattedAnimals.length });
      } catch (error: any) {
        console.error('❌ Erro ao listar animais públicos:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao listar animais' });
      }
    }

    if (path.match(/^\/api\/animals\/[^/]+$/) && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const animalId = path.split('/').pop() as string;
        const a: any = await db.animal.findUnique({ where: { id: animalId } });
        if (!a) return res.status(404).json({ error: 'Animal não encontrado' });
        const resolved = resolveAnimalAge(a);
        return res.status(200).json({
          animal: {
            id: a.id,
            name: a.name,
            species: a.species === 'DOG' ? 'Cachorro' : a.species === 'CAT' ? 'Gato' : a.species === 'BIRD' ? 'Ave' : a.species === 'RABBIT' ? 'Coelho' : 'Outro',
            breed: a.breed || 'Vira-Lata',
            age: resolved.ageLabel,
            ageMonths: resolved.ageMonths,
            birthDate: a.birthDate || null,
            gender: a.gender === 'MALE' ? 'Macho' : 'Fêmea',
            size: a.size === 'SMALL' ? 'Pequeno' : a.size === 'MEDIUM' ? 'Médio' : 'Grande',
            photo: a.image || 'https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400',
            photos: a.image ? [a.image] : ['https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400'],
            vaccinated: a.isVaccinated,
            neutered: a.isCastrated,
            description: a.description || 'Este animal está procurando um lar cheio de amor!',
            color: 'Não informado',
            rescueDate: a.createdAt.toISOString().split('T')[0],
            hasSpecialNeeds: a.hasSpecialNeeds || false,
            specialNeeds: a.specialNeeds || null,
          },
        });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao buscar animal' });
      }
    }

    // --- Admin Events Endpoints ---
    // GET all events (admin)
    if (path === '/api/admin/events' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const events = await db.event.findMany({
          orderBy: { startDate: 'desc' },
          include: {
            registrations: {
              where: { status: 'REGISTERED' },
            }
          }
        });
        return res.status(200).json({ events, total: events.length });
      } catch (error: any) {
        console.error('❌ Erro ao listar eventos:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao listar eventos' });
      }
    }

    // POST create event (admin)
    if (path === '/api/admin/events' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { title, description, type, startDate, endDate, location, address, latitude, longitude, maxAttendees, image, isActive } = body;
        if (!title || !type || !startDate) {
          return res.status(400).json({ error: 'Título, tipo e data de início são obrigatórios' });
        }
        const event = await db.event.create({
          data: {
            title,
            description: description || null,
            type,
            startDate: new Date(startDate),
            endDate: endDate ? new Date(endDate) : null,
            location: location || null,
            address: address || null,
            latitude: latitude ? parseFloat(latitude) : null,
            longitude: longitude ? parseFloat(longitude) : null,
            maxAttendees: maxAttendees ? parseInt(maxAttendees) : null,
            image: image || null,
            isActive: isActive !== undefined ? isActive : true,
            currentAttendees: 0
          }
        });
        return res.status(201).json({ message: 'Evento cadastrado com sucesso', event });
      } catch (error: any) {
        console.error('❌ Erro ao criar evento:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao criar evento' });
      }
    }

    // PUT update event (admin)
    if ((path.startsWith('/api/admin/events/') || path.match(/^\/api\/admin\/events\/[^\/]+$/)) && method === 'PUT') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/events\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/events\/([^\/]+)$/);
        const eventId = match?.[1];
        if (!eventId) {
          return res.status(400).json({ error: 'ID do evento é obrigatório' });
        }
        const { title, description, type, startDate, endDate, location, address, latitude, longitude, maxAttendees, image, isActive } = body;
        const updateData: any = {};
        if (title) updateData.title = title;
        if (description !== undefined) updateData.description = description || null;
        if (type) updateData.type = type;
        if (startDate) updateData.startDate = new Date(startDate);
        if (endDate !== undefined) updateData.endDate = endDate ? new Date(endDate) : null;
        if (location !== undefined) updateData.location = location || null;
        if (address !== undefined) updateData.address = address || null;
        if (latitude !== undefined) updateData.latitude = latitude ? parseFloat(latitude) : null;
        if (longitude !== undefined) updateData.longitude = longitude ? parseFloat(longitude) : null;
        if (maxAttendees !== undefined) updateData.maxAttendees = maxAttendees ? parseInt(maxAttendees) : null;
        if (image !== undefined) updateData.image = image || null;
        if (isActive !== undefined) updateData.isActive = isActive;
        const event = await db.event.update({
          where: { id: eventId },
          data: updateData
        });
        return res.status(200).json({ message: 'Evento atualizado com sucesso', event });
      } catch (error: any) {
        console.error('❌ Erro ao atualizar evento:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao atualizar evento' });
      }
    }

    // DELETE event (admin)
    if ((path.startsWith('/api/admin/events/') || path.match(/^\/api\/admin\/events\/[^\/]+$/)) && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let match = path.match(/\/api\/admin\/events\/([^\/]+)$/);
        if (!match) match = path.match(/\/admin\/events\/([^\/]+)$/);
        const eventId = match?.[1];
        if (!eventId) {
          return res.status(400).json({ error: 'ID do evento é obrigatório' });
        }
        await db.event.delete({
          where: { id: eventId }
        });
        return res.status(200).json({ message: 'Evento excluído com sucesso' });
      } catch (error: any) {
        console.error('❌ Erro ao excluir evento:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao excluir evento' });
      }
    }

    // --- Public Events Endpoint (for mobile app) ---
    if (path === '/api/events' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(200).json({ events: [] });
      }
      try {
        const events = await db.event.findMany({
          where: { 
            isActive: true,
            startDate: { gte: new Date() } // Apenas eventos futuros
          },
          orderBy: { startDate: 'asc' },
          include: {
            registrations: {
              where: { status: 'REGISTERED' },
            }
          }
        });
        // Format for mobile app
        const formattedEvents = events.map(e => {
          const startDate = new Date(e.startDate);
          const endDate = e.endDate ? new Date(e.endDate) : null;
          const monthNames = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
          const monthAbbr = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];
          
          const categoryMap: any = {
            'ADOPTION_FAIR': 'Adoção',
            'FUNDRAISING': 'Arrecadação',
            'VOLUNTEER_MEETING': 'Voluntariado',
            'MEDICAL_CAMPAIGN': 'Saúde',
            'EDUCATION': 'Educação',
            'OTHER': 'Outro'
          };

          // Formatar horários usando timezone do Brasil
          // O JavaScript converte automaticamente de UTC para o timezone especificado
          let timeStr = '';
          if (endDate) {
            const startTime = startDate.toLocaleTimeString('pt-BR', { 
              hour: '2-digit', 
              minute: '2-digit',
              timeZone: 'America/Sao_Paulo'
            });
            const endTime = endDate.toLocaleTimeString('pt-BR', { 
              hour: '2-digit', 
              minute: '2-digit',
              timeZone: 'America/Sao_Paulo'
            });
            timeStr = `${startTime} - ${endTime}`;
          } else {
            timeStr = startDate.toLocaleTimeString('pt-BR', { 
              hour: '2-digit', 
              minute: '2-digit',
              timeZone: 'America/Sao_Paulo'
            });
          }

          // Formatar data também usando timezone do Brasil
          const dateStr = startDate.toLocaleDateString('en-CA', { 
            timeZone: 'America/Sao_Paulo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
          });

          // Obter mês e dia usando timezone do Brasil
          const startDateBrazil = new Date(startDate.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));

          return {
            id: e.id,
            title: e.title,
            description: e.description || 'Participe e faça a diferença!',
            date: dateStr,
            time: timeStr,
            location: e.location || 'Local a definir',
            address: e.address || null,
            category: categoryMap[e.type] || 'Outro',
            type: e.type,
            vacancies: e.maxAttendees || 0,
            registered: e.registrations.length,
            image: e.image || 'https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=400',
            month: monthNames[startDateBrazil.getMonth()],
            monthAbbr: monthAbbr[startDateBrazil.getMonth()],
            day: startDateBrazil.getDate(),
          };
        });
        return res.status(200).json({ events: formattedEvents, total: formattedEvents.length });
      } catch (error: any) {
        console.error('❌ Erro ao listar eventos públicos:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao listar eventos' });
      }
    }

    if (path.match(/^\/api\/events\/[^/]+$/) && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const eventId = path.split('/').pop() as string;
        const e = await db.event.findUnique({
          where: { id: eventId },
          include: { registrations: { where: { status: 'REGISTERED' } } },
        });
        if (!e) return res.status(404).json({ error: 'Evento não encontrado' });
        const startDate = new Date(e.startDate);
        const endDate = e.endDate ? new Date(e.endDate) : null;
        const categoryMap: any = {
          ADOPTION_FAIR: 'Adoção',
          FUNDRAISING: 'Arrecadação',
          VOLUNTEER_MEETING: 'Voluntariado',
          MEDICAL_CAMPAIGN: 'Saúde',
          EDUCATION: 'Educação',
          OTHER: 'Outro',
        };
        let timeStr = '';
        if (endDate) {
          const startTime = startDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
          const endTime = endDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
          timeStr = `${startTime} - ${endTime}`;
        }
        return res.status(200).json({
          event: {
            id: e.id,
            title: e.title,
            description: e.description || 'Participe e faça a diferença!',
            date: startDate.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }),
            time: timeStr,
            location: e.location || 'Local a definir',
            address: e.address || null,
            category: categoryMap[e.type] || 'Outro',
            type: e.type,
            vacancies: e.maxAttendees || 0,
            registered: e.registrations.length,
            image: e.image || 'https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=400',
          },
        });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao buscar evento' });
      }
    }

    // --- Event Registration Endpoints (for mobile app) ---
    // GET check if user is registered in event
    if (path.startsWith('/api/events/') && path.endsWith('/registration') && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        // Extract event ID from path
        const eventId = path.replace('/api/events/', '').replace('/registration', '');
        
        // Get user from token
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        let userId = null;
        if (token) {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            userId = decoded.userId || decoded.id;
          } catch (e) {
            // Token inválido, continuar sem userId
          }
        }
        
        if (!userId) {
          return res.status(200).json({ isRegistered: false });
        }
        
        const registration = await db.eventRegistration.findUnique({
          where: {
            eventId_userId: {
              eventId,
              userId
            }
          }
        });
        
        return res.status(200).json({ 
          isRegistered: !!registration && registration.status === 'REGISTERED',
          registration: registration ? {
            id: registration.id,
            status: registration.status,
            createdAt: registration.createdAt
          } : null
        });
      } catch (error: any) {
        console.error('❌ Erro ao verificar registro:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao verificar registro' });
      }
    }

    // POST register for event
    if (path.startsWith('/api/events/') && path.endsWith('/register') && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        // Extract event ID from path
        const eventId = path.replace('/api/events/', '').replace('/register', '');
        
        // Get user from token
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        // Check if event exists
        const event = await db.event.findUnique({
          where: { id: eventId }
        });
        
        if (!event) {
          return res.status(404).json({ error: 'Evento não encontrado' });
        }
        
        if (!event.isActive) {
          return res.status(400).json({ error: 'Evento não está mais ativo' });
        }
        
        if (new Date(event.startDate) < new Date()) {
          return res.status(400).json({ error: 'Evento já começou' });
        }
        
        // Check if event has capacity
        if (event.maxAttendees && event.currentAttendees >= event.maxAttendees) {
          return res.status(400).json({ error: 'Evento lotado' });
        }
        
        // Check if user is already registered
        const existingRegistration = await db.eventRegistration.findUnique({
          where: {
            eventId_userId: {
              eventId,
              userId
            }
          }
        });
        
        if (existingRegistration) {
          if (existingRegistration.status === 'REGISTERED') {
            return res.status(400).json({ error: 'Você já está inscrito neste evento' });
          } else {
            // Re-register if previously cancelled
            await db.eventRegistration.update({
              where: { id: existingRegistration.id },
              data: { status: 'REGISTERED' }
            });
            await db.event.update({
              where: { id: eventId },
              data: { currentAttendees: { increment: 1 } }
            });
            return res.status(200).json({ 
              message: 'Inscrição realizada com sucesso',
              registration: existingRegistration
            });
          }
        }
        
        // Create registration
        const registration = await db.eventRegistration.create({
          data: {
            eventId,
            userId,
            status: 'REGISTERED',
            notes: body.notes || null
          }
        });
        
        // Update event attendee count
        await db.event.update({
          where: { id: eventId },
          data: {
            currentAttendees: { increment: 1 }
          }
        });
        
        return res.status(201).json({ 
          message: 'Inscrição realizada com sucesso! Nos vemos lá! 🎉',
          registration 
        });
      } catch (error: any) {
        console.error('❌ Erro ao registrar em evento:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao registrar em evento' });
      }
    }

    // DELETE cancel event registration
    if (path.startsWith('/api/events/') && path.endsWith('/register') && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        // Extract event ID from path
        const eventId = path.replace('/api/events/', '').replace('/register', '');
        
        // Get user from token
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        // Find registration
        const registration = await db.eventRegistration.findUnique({
          where: {
            eventId_userId: {
              eventId,
              userId
            }
          }
        });
        
        if (!registration || registration.status !== 'REGISTERED') {
          return res.status(404).json({ error: 'Inscrição não encontrada' });
        }
        
        // Update registration status to CANCELLED
        await db.eventRegistration.update({
          where: { id: registration.id },
          data: { status: 'CANCELLED' }
        });
        
        // Decrease event attendee count
        await db.event.update({
          where: { id: eventId },
          data: {
            currentAttendees: { decrement: 1 }
          }
        });
        
        return res.status(200).json({ 
          message: 'Inscrição cancelada com sucesso',
          registration 
        });
      } catch (error: any) {
        console.error('❌ Erro ao cancelar inscrição:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao cancelar inscrição' });
      }
    }

    // --- Event Registrations List (admin) ---
    if (path.startsWith('/api/admin/events/') && path.endsWith('/registrations') && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        // Extract event ID from path
        const eventId = path.replace('/api/admin/events/', '').replace('/registrations', '');
        
        const registrations = await db.eventRegistration.findMany({
          where: {
            eventId,
            status: 'REGISTERED'
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                phone: true
              }
            },
            event: {
              select: {
                title: true,
                startDate: true,
                location: true
              }
            }
          },
          orderBy: {
            createdAt: 'desc'
          }
        });
        
        return res.status(200).json({ 
          registrations: registrations.map(r => ({
            id: r.id,
            userId: r.userId,
            userName: r.user.name,
            userEmail: r.user.email,
            userPhone: r.user.phone,
            status: r.status,
            notes: r.notes,
            createdAt: r.createdAt,
            eventTitle: r.event.title,
            eventDate: r.event.startDate,
            eventLocation: r.event.location
          })),
          total: registrations.length
        });
      } catch (error: any) {
        console.error('❌ Erro ao listar inscrições:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao listar inscrições' });
      }
    }

    // --- Adoption Request Endpoint (for mobile app) ---
    if (path === '/api/adoptions/request' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { animalId, name, email, phone, message, visitDate, period } = body || {};
        // Só com conta: o pedido é sempre da conta do token (não confia em userId vindo do app).
        // Não existe mais visitante — nada de criar usuário a partir de e-mail.
        let authUserId: string | null = null;
        try { authUserId = decodeAuthUser(req)?.userId || null; } catch { authUserId = null; }
        if (!authUserId) {
          return res.status(401).json({ error: 'Entre na sua conta para pedir uma visita.' });
        }
        if (!animalId) {
          return res.status(400).json({ error: 'ID do animal é obrigatório' });
        }
        const finalUserId: string = authUserId;
        if (authUserId && phone) {
          // Conta sem telefone: guarda o que o membro informou agora
          await db.$executeRawUnsafe(
            `UPDATE users SET phone = $2, "updatedAt" = NOW() WHERE id = $1 AND (phone IS NULL OR phone = '')`,
            authUserId,
            String(phone).replace(/\D/g, '').slice(0, 11),
          ).catch(() => {});
        }
        // Criar registro de adoção
        const adoption = await db.adoption.create({
          data: {
            animalId,
            userId: finalUserId,
            status: 'PENDING',
            notes: adoptionNotes({ name, email, phone, message, visitDate, period })
          }
        });
        return res.status(201).json({ 
          message: 'Solicitação de visita registrada com sucesso! Um voluntário entrará em contato em breve.',
          adoption 
        });
      } catch (error: any) {
        console.error('❌ Erro ao registrar interesse em adoção:', error);
        return res.status(500).json({ error: error?.message || 'Erro ao registrar interesse' });
      }
    }

    if (path === '/api/admin/adoptions' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const adoptions = await db.adoption.findMany({
          include: {
            animal: { select: { id: true, name: true, species: true, image: true } },
            user: { select: { id: true, name: true, email: true, phone: true } },
          },
          orderBy: { applicationDate: 'desc' },
          take: 200,
        });
        return res.status(200).json({ adoptions, total: adoptions.length });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao listar adoções' });
      }
    }

    if (path === '/api/admin/adoptions/status' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const { id, status, notes } = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const nextStatus = String(status || '').toUpperCase();
        if (!id || !['PENDING', 'APPROVED', 'REJECTED', 'COMPLETED', 'CANCELLED'].includes(nextStatus)) {
          return res.status(400).json({ error: 'id e status válidos são obrigatórios' });
        }
        const data: any = { status: nextStatus, notes: notes || undefined };
        if (nextStatus === 'APPROVED') data.approvedDate = new Date();
        if (nextStatus === 'COMPLETED') {
          data.completedDate = new Date();
          const current = await db.adoption.findUnique({ where: { id } });
          if (current?.animalId) {
            await db.animal.update({ where: { id: current.animalId }, data: { isAdopted: true, isActive: false } });
          }
        }
        const adoption = await db.adoption.update({ where: { id }, data });
        return res.status(200).json({ message: 'Status atualizado', adoption });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao atualizar adoção' });
      }
    }

    // ==========================================
    // APP CONFIGURATION ENDPOINTS
    // ==========================================

    // GET help info (public - for mobile app)
    if (path === '/api/app/help-info' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const helpInfos = await db.helpInfo.findMany({
          where: { isActive: true },
          orderBy: { order: 'asc' },
          select: {
            id: true,
            category: true,
            title: true,
            description: true,
            items: true,
            order: true,
          }
        });
        return res.status(200).json({ helpInfos });
      } catch (error: any) {
        console.error('❌ Error loading help info:', error);
        // Se a tabela não existir ainda, retornar array vazio
        if (error.message?.includes('does not exist') || error.code === 'P2021') {
          return res.status(200).json({ helpInfos: [] });
        }
        return res.status(500).json({ error: 'Error loading help information' });
      }
    }

    // GET app configuration (public endpoint for mobile app)
    if (path === '/api/app/config' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const configs = await db.systemConfig.findMany({
          where: { isPublic: true },
        });
        console.log('📊 Configurações públicas encontradas:', configs.length);
        const configObject: any = {};
        configs.forEach((config) => {
          if (config.type === 'JSON') {
            try {
              configObject[config.key] = JSON.parse(config.value);
            } catch {
              configObject[config.key] = config.value;
            }
          } else if (config.type === 'BOOLEAN') {
            configObject[config.key] = config.value === 'true';
          } else if (config.type === 'NUMBER') {
            configObject[config.key] = parseFloat(config.value);
          } else {
            configObject[config.key] = config.value;
          }
        });
        console.log('✅ Configurações retornadas:', Object.keys(configObject));
        return res.status(200).json(configObject);
      } catch (error: any) {
        console.error('❌ Error loading app config:', error);
        return res.status(500).json({ error: 'Error loading configuration' });
      }
    }

    // GET app configuration (admin - all configs)
    if (path === '/api/admin/app/config' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        // Aceitar token demo ou JWT válido
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            // Token inválido
          }
        }
        if (!isAuthorized) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        const configs = await db.systemConfig.findMany({
          orderBy: { key: 'asc' },
        });
        const configObject: any = {};
        configs.forEach((config) => {
          if (config.type === 'JSON') {
            try {
              configObject[config.key] = JSON.parse(config.value);
            } catch {
              configObject[config.key] = config.value;
            }
          } else if (config.type === 'BOOLEAN') {
            configObject[config.key] = config.value === 'true';
          } else if (config.type === 'NUMBER') {
            configObject[config.key] = parseFloat(config.value);
          } else {
            configObject[config.key] = config.value;
          }
        });
        return res.status(200).json(configObject);
      } catch (error: any) {
        console.error('❌ Error loading admin app config:', error);
        return res.status(500).json({ error: 'Error loading configuration' });
      }
    }

    // PUT app configuration (admin only)
    if (path === '/api/admin/app/config' && method === 'PUT') {
      console.log('📝 PUT /api/admin/app/config - Request received');
      const db = getPrisma();
      if (!db) {
        console.error('❌ Database not configured');
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          console.error('❌ No token provided');
          return res.status(401).json({ error: 'Unauthorized' });
        }
        // Aceitar token demo ou JWT válido
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
          console.log('✅ Demo token accepted');
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
              console.log('✅ Token verified, role:', decoded.role);
            }
          } catch {
            console.error('❌ Invalid token');
          }
        }
        if (!isAuthorized) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        const {
          logoUrl,
          appName,
          appSubtitle,
          loginLogoUrl,
          loginAppName,
          loginIcon,
          loginIconImage,
          pixKey,
          pixHolderName,
          pixCity,
        } = body;

        // Update or create configs
        // Marca antiga (logo/nome/tela de login): só grava o que veio no body. O admin novo não manda
        // mais esses campos (o app não usa), então salvar o PIX não apaga nada.
        const branding: [string, any, string][] = [
          ['app.logoUrl', logoUrl, ''],
          ['app.name', appName, 'Liga do Bem'],
          ['app.subtitle', appSubtitle, 'Botucatu'],
          ['login.logoUrl', loginLogoUrl, ''],
          ['login.appName', loginAppName, 'Liga do Bem'],
          ['login.icon', loginIcon, '🐾'],
          ['login.iconImage', loginIconImage, ''],
        ];
        const configsToUpdate = branding
          .filter(([, v]) => v !== undefined)
          .map(([key, v, fallback]) => ({ key, value: v || fallback, type: 'STRING', isPublic: true }));

        // PIX: só atualiza se o campo veio no body (permite salvar branding sem apagar PIX)
        if (pixKey !== undefined) {
          configsToUpdate.push({
            key: 'donation.pixKey',
            value: String(pixKey || '').replace(/\D/g, '') || String(pixKey || ''),
            type: 'STRING',
            isPublic: true,
          });
        }
        if (pixHolderName !== undefined) {
          configsToUpdate.push({
            key: 'donation.pixHolderName',
            value: String(pixHolderName || 'Liga do Bem Botucatu'),
            type: 'STRING',
            isPublic: true,
          });
        }
        if (pixCity !== undefined) {
          configsToUpdate.push({
            key: 'donation.pixCity',
            value: String(pixCity || 'Botucatu'),
            type: 'STRING',
            isPublic: true,
          });
        }
        if (body?.contactEmail !== undefined) {
          configsToUpdate.push({
            key: 'org.contactEmail',
            value: String(body.contactEmail || ''),
            type: 'STRING',
            isPublic: true,
          });
        }
        if (body?.contactPhone !== undefined) {
          configsToUpdate.push({
            key: 'org.contactPhone',
            value: String(body.contactPhone || ''),
            type: 'STRING',
            isPublic: true,
          });
        }
        if (body?.renewWarnDays !== undefined) {
          const d = Number(body.renewWarnDays);
          if (!Number.isInteger(d) || d < 0 || d > 60) {
            return res.status(400).json({ error: 'Aviso de vencimento: de 0 a 60 dias (0 desliga).' });
          }
          configsToUpdate.push({ key: 'membership.renewWarnDays', value: String(d), type: 'NUMBER', isPublic: true });
        }
        if (body?.membershipDisclaimer !== undefined) {
          configsToUpdate.push({
            key: 'membership.disclaimer',
            value: String(body.membershipDisclaimer || ''),
            type: 'STRING',
            isPublic: true,
          });
        }

        // Atualiza ou cria, sem upsert do Prisma (ele usaria ON CONFLICT (key); o único agora é ("orgId", key))
        for (const config of configsToUpdate) {
          const o = orgScope(5);
          const n = await db.$executeRawUnsafe(
            `UPDATE system_config SET value = $2, type = $3::"ConfigType", "isPublic" = $4, "updatedAt" = NOW()
              WHERE key = $1${o.where}`,
            config.key, config.value, config.type, !!config.isPublic, ...o.params,
          );
          if (Number(n) > 0) continue;
          const c = orgScope(6);
          await db.$executeRawUnsafe(
            `INSERT INTO system_config (id, key, value, type, "isPublic"${c.col}, "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4::"ConfigType", $5${c.val}, NOW(), NOW())`,
            require('crypto').randomUUID(), config.key, config.value, config.type, !!config.isPublic, ...c.params,
          );
        }

        return res.status(200).json({ message: 'Configuration updated successfully' });
      } catch (error: any) {
        console.error('❌ Error updating app config:', error);
        return res.status(500).json({ error: 'Error updating configuration' });
      }
    }

    // ============ HELP INFO ENDPOINTS (ADMIN) ============
    
    // GET all help info (admin)
    if (path === '/api/admin/help-info' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const helpInfos = await db.helpInfo.findMany({
          orderBy: { order: 'asc' },
        });
        return res.status(200).json({ helpInfos });
      } catch (error: any) {
        console.error('❌ Error loading help info:', error);
        return res.status(500).json({ error: 'Error loading help information' });
      }
    }

    // POST help info (admin)
    if (path === '/api/admin/help-info' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const { category, title, description, items, order, isActive } = body;
        if (!category || !title || !items) {
          return res.status(400).json({ error: 'Category, title and items are required' });
        }

        const helpInfo = await db.helpInfo.create({
          data: {
            category,
            title,
            description: description || null,
            items: items,
            order: order || 0,
            isActive: isActive !== undefined ? isActive : true,
          },
        });

        return res.status(201).json({ helpInfo });
      } catch (error: any) {
        console.error('❌ Error creating help info:', error);
        if (error.code === 'P2002') {
          return res.status(400).json({ error: 'Category already exists' });
        }
        return res.status(500).json({ error: 'Error creating help information' });
      }
    }

    // PUT help info (admin)
    if (path.startsWith('/api/admin/help-info/') && method === 'PUT') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const id = path.split('/api/admin/help-info/')[1];
        const { category, title, description, items, order, isActive } = body;

        const helpInfo = await db.helpInfo.update({
          where: { id },
          data: {
            ...(category && { category }),
            ...(title && { title }),
            ...(description !== undefined && { description }),
            ...(items && { items }),
            ...(order !== undefined && { order }),
            ...(isActive !== undefined && { isActive }),
          },
        });

        return res.status(200).json({ helpInfo });
      } catch (error: any) {
        console.error('❌ Error updating help info:', error);
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'Help info not found' });
        }
        return res.status(500).json({ error: 'Error updating help information' });
      }
    }

    // DELETE help info (admin)
    if (path.startsWith('/api/admin/help-info/') && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const id = path.split('/api/admin/help-info/')[1];
        await db.helpInfo.delete({
          where: { id },
        });

        return res.status(200).json({ message: 'Help info deleted successfully' });
      } catch (error: any) {
        console.error('❌ Error deleting help info:', error);
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'Help info not found' });
        }
        return res.status(500).json({ error: 'Error deleting help information' });
      }
    }

    // ============ PETS ENDPOINTS ============
    
    // GET user pets
    if (path === '/api/user/pets' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const pets = await db.pet.findMany({
          where: { userId },
          include: {
            vaccinations: {
              orderBy: { applicationDate: 'desc' },
            },
          },
          orderBy: { createdAt: 'desc' },
        });

        return res.status(200).json({ pets });
      } catch (error: any) {
        console.error('❌ Error loading pets:', error);
        if (error.message?.includes('does not exist') || error.code === 'P2021') {
          return res.status(200).json({ pets: [] });
        }
        return res.status(500).json({ error: 'Error loading pets' });
      }
    }

    // POST user pet
    if (path === '/api/user/pets' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const { name, species, breed, birthDate, photo, gender, color, weight, microchip, notes } = body;
        if (!name || !species) {
          return res.status(400).json({ error: 'Nome e espécie são obrigatórios' });
        }

        const pet = await db.pet.create({
          data: {
            userId,
            name,
            species,
            breed: breed || null,
            birthDate: birthDate ? new Date(birthDate) : null,
            photo: photo || null,
            gender: gender || null,
            color: color || null,
            weight: weight || null,
            microchip: microchip || null,
            notes: notes || null,
          },
          include: {
            vaccinations: true,
          },
        });

        return res.status(201).json({ pet });
      } catch (error: any) {
        console.error('❌ Error creating pet:', error);
        if (error.code === 'P2003') {
          return res.status(401).json({ error: 'Sessão inválida. Faça login novamente.' });
        }
        if (error.message?.includes('does not exist') || error.code === 'P2021') {
          return res.status(503).json({ error: 'Tabela de pets não configurada no banco. Contate o suporte.' });
        }
        return res.status(500).json({ error: 'Erro ao criar pet. Tente novamente.' });
      }
    }

    // GET user pet by id
    if (path.startsWith('/api/user/pets/') && method === 'GET' && !path.includes('/vaccinations')) {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const petId = path.split('/api/user/pets/')[1];
        const pet = await db.pet.findFirst({
          where: { id: petId, userId },
          include: {
            vaccinations: {
              orderBy: { applicationDate: 'desc' },
            },
          },
        });

        if (!pet) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        return res.status(200).json({ pet });
      } catch (error: any) {
        console.error('❌ Error loading pet:', error);
        return res.status(500).json({ error: 'Error loading pet' });
      }
    }

    // PUT user pet
    if (path.startsWith('/api/user/pets/') && method === 'PUT' && !path.includes('/vaccinations')) {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const petId = path.split('/api/user/pets/')[1];
        const { name, species, breed, birthDate, photo, gender, color, weight, microchip, notes } = body;

        // Dono primeiro: antes, o pet era alterado e só depois conferido (a alteração já tinha acontecido)
        const owned = await db.pet.findFirst({ where: { id: petId, userId }, select: { id: true } });
        if (!owned) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        const pet = await db.pet.update({
          where: { id: petId },
          data: {
            ...(name && { name }),
            ...(species && { species }),
            ...(breed !== undefined && { breed }),
            ...(birthDate !== undefined && { birthDate: birthDate ? new Date(birthDate) : null }),
            ...(photo !== undefined && { photo }),
            ...(gender !== undefined && { gender }),
            ...(color !== undefined && { color }),
            ...(weight !== undefined && { weight }),
            ...(microchip !== undefined && { microchip }),
            ...(notes !== undefined && { notes }),
          },
          include: {
            vaccinations: {
              orderBy: { applicationDate: 'desc' },
            },
          },
        });

        // Verificar se o pet pertence ao usuário
        if (pet.userId !== userId) {
          return res.status(403).json({ error: 'Acesso negado' });
        }

        return res.status(200).json({ pet });
      } catch (error: any) {
        console.error('❌ Error updating pet:', error);
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }
        return res.status(500).json({ error: 'Error updating pet' });
      }
    }

    // DELETE user pet
    if (path.startsWith('/api/user/pets/') && method === 'DELETE' && !path.includes('/vaccinations')) {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const petId = path.split('/api/user/pets/')[1];
        const pet = await db.pet.findFirst({
          where: { id: petId, userId },
        });

        if (!pet) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        await db.pet.delete({
          where: { id: petId },
        });

        return res.status(200).json({ message: 'Pet deletado com sucesso' });
      } catch (error: any) {
        console.error('❌ Error deleting pet:', error);
        return res.status(500).json({ error: 'Error deleting pet' });
      }
    }

    // ============ VACCINATIONS ENDPOINTS ============
    
    // GET pet vaccinations
    if (path.startsWith('/api/user/pets/') && path.endsWith('/vaccinations') && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const petId = path.split('/api/user/pets/')[1].replace('/vaccinations', '');
        const pet = await db.pet.findFirst({
          where: { id: petId, userId },
        });

        if (!pet) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        const vaccinations = await db.vaccination.findMany({
          where: { petId },
          orderBy: { applicationDate: 'desc' },
        });

        return res.status(200).json({ vaccinations });
      } catch (error: any) {
        console.error('❌ Error loading vaccinations:', error);
        if (error.message?.includes('does not exist') || error.code === 'P2021') {
          return res.status(200).json({ vaccinations: [] });
        }
        return res.status(500).json({ error: 'Error loading vaccinations' });
      }
    }

    // POST pet vaccination
    if (path.startsWith('/api/user/pets/') && path.endsWith('/vaccinations') && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const petId = path.split('/api/user/pets/')[1].replace('/vaccinations', '');
        const pet = await db.pet.findFirst({
          where: { id: petId, userId },
        });

        if (!pet) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        const { 
          vaccineName, 
          vaccineType, 
          applicationDate, 
          nextDoseDate, 
          batchNumber, 
          veterinarian, 
          veterinarianCRMV, 
          clinicName, 
          clinicId, 
          notes 
        } = body;

        if (!vaccineName || !applicationDate) {
          return res.status(400).json({ error: 'Nome da vacina e data de aplicação são obrigatórios' });
        }

        const vaccination = await db.vaccination.create({
          data: {
            petId,
            vaccineName,
            vaccineType: vaccineType || null,
            applicationDate: new Date(applicationDate),
            nextDoseDate: nextDoseDate ? new Date(nextDoseDate) : null,
            batchNumber: batchNumber || null,
            veterinarian: veterinarian || null,
            veterinarianCRMV: veterinarianCRMV || null,
            clinicName: clinicName || null,
            clinicId: clinicId || null,
            notes: notes || null,
          },
        });

        return res.status(201).json({ vaccination });
      } catch (error: any) {
        console.error('❌ Error creating vaccination:', error);
        return res.status(500).json({ error: 'Error creating vaccination' });
      }
    }

    // PUT vaccination
    if (path.startsWith('/api/user/pets/') && path.includes('/vaccinations/') && method === 'PUT') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const pathParts = path.split('/api/user/pets/')[1].split('/');
        const petId = pathParts[0];
        const vaccinationId = pathParts[2];

        const pet = await db.pet.findFirst({
          where: { id: petId, userId },
        });

        if (!pet) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        const { 
          vaccineName, 
          vaccineType, 
          applicationDate, 
          nextDoseDate, 
          batchNumber, 
          veterinarian, 
          veterinarianCRMV, 
          clinicName, 
          clinicId, 
          notes 
        } = body;

        const vaccination = await db.vaccination.update({
          where: { id: vaccinationId },
          data: {
            ...(vaccineName && { vaccineName }),
            ...(vaccineType !== undefined && { vaccineType }),
            ...(applicationDate && { applicationDate: new Date(applicationDate) }),
            ...(nextDoseDate !== undefined && { nextDoseDate: nextDoseDate ? new Date(nextDoseDate) : null }),
            ...(batchNumber !== undefined && { batchNumber }),
            ...(veterinarian !== undefined && { veterinarian }),
            ...(veterinarianCRMV !== undefined && { veterinarianCRMV }),
            ...(clinicName !== undefined && { clinicName }),
            ...(clinicId !== undefined && { clinicId }),
            ...(notes !== undefined && { notes }),
          },
        });

        return res.status(200).json({ vaccination });
      } catch (error: any) {
        console.error('❌ Error updating vaccination:', error);
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'Vacinação não encontrada' });
        }
        return res.status(500).json({ error: 'Error updating vaccination' });
      }
    }

    // DELETE vaccination
    if (path.startsWith('/api/user/pets/') && path.includes('/vaccinations/') && method === 'DELETE') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            return res.status(401).json({ error: 'Token inválido' });
          }
        } catch (e: any) {
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }

        const pathParts = path.split('/api/user/pets/')[1].split('/');
        const petId = pathParts[0];
        const vaccinationId = pathParts[2];

        const pet = await db.pet.findFirst({
          where: { id: petId, userId },
        });

        if (!pet) {
          return res.status(404).json({ error: 'Pet não encontrado' });
        }

        await db.vaccination.delete({
          where: { id: vaccinationId },
        });

        return res.status(200).json({ message: 'Vacinação deletada com sucesso' });
      } catch (error: any) {
        console.error('❌ Error deleting vaccination:', error);
        return res.status(500).json({ error: 'Error deleting vaccination' });
      }
    }

    // ============ APP VERSION ENDPOINTS ============
    
    // GET current app version (public - for mobile app)
    if (path === '/api/app/version' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const platform = req.query?.platform || 'android';
        const currentVersion = req.query?.version || '1.0.0';
        const currentVersionCode = parseInt(req.query?.versionCode || '1', 10);

        // Buscar versão mais recente disponível COM APK e que está ATIVA
        // IMPORTANTE: Só retorna versões que estão marcadas como isActive=true
        // Isso permite controle: apenas versões liberadas pelo admin aparecem
        const latestVersion = await db.appVersion.findFirst({
          where: {
            platform,
            isActive: true, // Apenas versões ativas (liberadas pelo admin)
            apkUrl: { not: null }, // Apenas versões com APK disponível
          },
          orderBy: { versionCode: 'desc' },
        });

        if (!latestVersion || !latestVersion.apkUrl) {
          console.log('📱 Nenhuma versão com APK disponível encontrada');
          return res.status(200).json({
            hasUpdate: false,
            currentVersion,
            currentVersionCode,
            message: 'Nenhuma versão disponível para download',
          });
        }

        // Comparação estrita: só há atualização se versionCode for MAIOR
        const hasUpdate = latestVersion.versionCode > currentVersionCode;
        const isMandatory = hasUpdate && latestVersion.isMandatory;
        
        // Verificar se a versão atual é menor que a mínima obrigatória
        let isBlocked = false;
        if (latestVersion.minVersion) {
          const minVersionCode = await db.appVersion.findFirst({
            where: {
              platform,
              version: latestVersion.minVersion,
            },
          });
          if (minVersionCode && currentVersionCode < minVersionCode.versionCode) {
            isBlocked = true;
          }
        }

        // Log para debug
        console.log('📱 Verificação de versão:', {
          currentVersion,
          currentVersionCode,
          latestVersion: latestVersion.version,
          latestVersionCode: latestVersion.versionCode,
          hasUpdate,
          isMandatory,
        });

        return res.status(200).json({
          hasUpdate,
          isMandatory: isMandatory || isBlocked,
          isBlocked,
          currentVersion,
          currentVersionCode,
          latestVersion: hasUpdate ? {
            version: latestVersion.version,
            versionCode: latestVersion.versionCode,
            apkUrl: latestVersion.apkUrl,
            apkSize: latestVersion.apkSize,
            releaseNotes: latestVersion.releaseNotes,
            minVersion: latestVersion.minVersion,
          } : null,
        });
      } catch (error: any) {
        console.error('❌ Error loading app version:', error);
        if (error.message?.includes('does not exist') || error.code === 'P2021') {
          return res.status(200).json({
            hasUpdate: false,
            currentVersion: req.query?.version || '1.0.0',
            currentVersionCode: parseInt(req.query?.versionCode || '1', 10),
          });
        }
        return res.status(500).json({ error: 'Error loading app version' });
      }
    }

    // GET all app versions (admin)
    if (path === '/api/admin/app/versions' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const platform = req.query?.platform || 'android';
        const versions = await db.appVersion.findMany({
          where: { platform },
          orderBy: { versionCode: 'desc' },
        });

        return res.status(200).json({ versions });
      } catch (error: any) {
        console.error('❌ Error loading app versions:', error);
        return res.status(500).json({ error: 'Error loading app versions' });
      }
    }

    // POST app version (admin)
    if (path === '/api/admin/app/versions' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const { version, versionCode, minVersion, apkUrl, apkSize, releaseNotes, isMandatory, platform } = body;
        if (!version || !versionCode) {
          return res.status(400).json({ error: 'Version and versionCode are required' });
        }

        // IMPORTANTE: Se não forneceu apkUrl, criar versão sem APK
        // O APK deve ser enviado via endpoint /upload depois
        if (!apkUrl) {
          console.log('⚠️ Versão criada sem APK. Use o endpoint /upload para enviar o APK.');
        }

        // Desativar versões anteriores se esta for obrigatória
        if (isMandatory) {
          await db.appVersion.updateMany({
            where: {
              platform: platform || 'android',
              isActive: true,
            },
            data: {
              isActive: false,
            },
          });
        }

        const appVersion = await db.appVersion.create({
          data: {
            version,
            versionCode,
            minVersion: minVersion || null,
            apkUrl: apkUrl || null,
            apkSize: apkSize || null,
            releaseNotes: releaseNotes || null,
            isMandatory: isMandatory || false,
            platform: platform || 'android',
            isActive: true,
          },
        });

        return res.status(201).json({ 
          appVersion,
          message: apkUrl ? 'Versão criada com APK' : 'Versão criada. Use /upload para enviar o APK.',
        });
      } catch (error: any) {
        console.error('❌ Error creating app version:', error);
        if (error.code === 'P2002') {
          return res.status(400).json({ error: 'Version or versionCode already exists' });
        }
        return res.status(500).json({ error: 'Error creating app version' });
      }
    }

    // POST /api/admin/app/upload-apk - Upload APK e criar versão
    if (path === '/api/admin/app/upload-apk' && method === 'POST') {
      console.log('📤 POST /api/admin/app/upload-apk - Iniciando processamento');
      
      // Função helper para garantir CORS em erros
      const sendErrorWithCORS = (status: number, message: string) => {
        res.setHeader('Access-Control-Allow-Origin', allowOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        return res.status(status).json({ error: message });
      };
      
      const db = getPrisma();
      if (!db) {
        console.error('❌ Database not configured');
        return sendErrorWithCORS(503, 'Database not configured');
      }
      
      return new Promise((resolve) => {
        try {
          // Verificar autenticação
          const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
          console.log('🔑 Token check:', {
            'x-admin-token': req.headers['x-admin-token'] ? 'present' : 'missing',
            'authorization': req.headers['authorization'] ? 'present' : 'missing',
            'token-prefix': token ? token.substring(0, 20) : 'missing'
          });
          
          if (!token) {
            console.error('❌ No token provided');
            return resolve(sendErrorWithCORS(401, 'Unauthorized'));
          }
          let isAuthorized = false;
          if (isDemoAdminToken(token)) {
            isAuthorized = true;
            console.log('✅ Demo token accepted');
          } else {
            try {
              const decoded: any = jwt.verify(token, JWT_SECRET);
              if (decoded.role === 'ADMIN') {
                isAuthorized = true;
                console.log('✅ JWT token verified');
              }
            } catch (error) {
              console.error('❌ JWT verification failed:', error);
              isAuthorized = false;
            }
          }
          if (!isAuthorized) {
            console.error('❌ Not authorized');
            return resolve(sendErrorWithCORS(403, 'Forbidden'));
          }

          const contentType = req.headers['content-type'] || '';
          if (!contentType.includes('multipart/form-data')) {
            return resolve(res.status(400).json({ error: 'Content-Type must be multipart/form-data' }));
          }

          // Processar multipart/form-data com busboy
          const busboy = Busboy({ headers: req.headers as any });
          const fields: any = {};
          let fileData: Buffer | null = null;
          let fileName = '';
          let fileSize = 0;

          busboy.on('file', (name, file, info) => {
            const { filename, encoding, mimeType } = info;
            fileName = filename || 'app.apk';
            console.log(`📥 Recebendo arquivo: ${fileName}, tipo: ${mimeType}`);
            
            const chunks: Buffer[] = [];
            file.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
              fileSize += chunk.length;
            });
            
            file.on('end', () => {
              fileData = Buffer.concat(chunks);
              console.log(`✅ Arquivo recebido: ${fileName}, tamanho: ${fileSize} bytes`);
            });
          });

          busboy.on('field', (name, value) => {
            fields[name] = value;
            console.log(`📝 Campo: ${name} = ${value}`);
          });

          busboy.on('finish', async () => {
            try {
              if (!fileData) {
                return resolve(res.status(400).json({ error: 'Arquivo APK não fornecido' }));
              }

              const { version, versionCode, releaseNotes, isMandatory } = fields;

              if (!version || !versionCode) {
                return resolve(res.status(400).json({ error: 'Versão e código de versão são obrigatórios' }));
              }

              // Verificar se já existe versão
              const existingVersion = await db.appVersion.findFirst({
                where: { versionCode: parseInt(versionCode, 10), platform: fields.platform || 'android' }
              });

              if (existingVersion) {
                return resolve(res.status(400).json({ error: `Já existe uma versão com código ${versionCode}` }));
              }

              // No Vercel, salvar em /tmp (único diretório writable)
              const uploadsDir = '/tmp/uploads/apks';
              if (!fs.existsSync(uploadsDir)) {
                fs.mkdirSync(uploadsDir, { recursive: true });
              }

              const timestamp = Date.now();
              const savedFileName = `liga-do-bem-v${version}-${timestamp}.apk`;
              const filePath = path.join(uploadsDir, savedFileName);
              
              fs.writeFileSync(filePath, fileData);
              console.log(`💾 Arquivo salvo em: ${filePath}`);

              // Criar versão no banco
              // No Vercel, vamos salvar o caminho relativo
              // Em produção, você pode fazer upload para S3/Blob Storage e salvar a URL
              const apkUrl = `/tmp/uploads/apks/${savedFileName}`; // Caminho temporário
              
              const appVersion = await db.appVersion.create({
                data: {
                  version: version,
                  versionCode: parseInt(versionCode, 10),
                  apkUrl: apkUrl, // Em produção, usar URL do storage
                  apkSize: fileSize,
                  releaseNotes: releaseNotes || null,
                  isMandatory: isMandatory === 'true' || isMandatory === true,
                  isActive: true,
                  platform: 'android'
                }
              });

              console.log('✅ APK uploadado e versão criada:', appVersion.id);

              return resolve(res.status(201).json({
                message: 'APK uploadado com sucesso',
                version: {
                  id: appVersion.id,
                  version: appVersion.version,
                  versionCode: appVersion.versionCode,
                  apkUrl: appVersion.apkUrl,
                  apkSize: appVersion.apkSize,
                  releaseNotes: appVersion.releaseNotes,
                  isMandatory: appVersion.isMandatory,
                  isActive: appVersion.isActive
                }
              }));
            } catch (error: any) {
              console.error('❌ Error processing upload:', error);
              return resolve(res.status(500).json({ error: 'Error processing upload: ' + (error?.message || 'Unknown error') }));
            }
          });

          busboy.on('error', (error: any) => {
            console.error('❌ Busboy error:', error);
            return resolve(res.status(500).json({ error: 'Error parsing form data' }));
          });

          // No Vercel serverless, o body pode vir como buffer
          // Precisamos acessar o body raw antes do parsing
          // Vercel passa o body como buffer para multipart
          if (req.body && Buffer.isBuffer(req.body)) {
            busboy.end(req.body);
          } else if (req.body && typeof req.body === 'string') {
            // Se for string, converter para buffer
            busboy.end(Buffer.from(req.body, 'binary'));
          } else if (req.on && typeof req.on === 'function') {
            // Tentar usar como stream
            req.pipe(busboy);
          } else {
            return resolve(res.status(400).json({ error: 'Invalid request body format for multipart upload' }));
          }
        } catch (error: any) {
          console.error('❌ Error uploading APK:', error);
          return resolve(res.status(500).json({ error: 'Error uploading APK: ' + (error?.message || 'Unknown error') }));
        }
      });
    }

    // PUT app version (admin)
    if (path.startsWith('/api/admin/app/versions/') && method === 'PUT' && !path.includes('/upload')) {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const id = path.split('/api/admin/app/versions/')[1];
        const { version, versionCode, minVersion, apkUrl, apkSize, releaseNotes, isMandatory, isActive, platform } = body;

        const appVersion = await db.appVersion.update({
          where: { id },
          data: {
            ...(version && { version }),
            ...(versionCode !== undefined && { versionCode }),
            ...(minVersion !== undefined && { minVersion }),
            ...(apkUrl !== undefined && { apkUrl }),
            ...(apkSize !== undefined && { apkSize }),
            ...(releaseNotes !== undefined && { releaseNotes }),
            ...(isMandatory !== undefined && { isMandatory }),
            ...(isActive !== undefined && { isActive }),
            ...(platform && { platform }),
          },
        });

        return res.status(200).json({ appVersion });
      } catch (error: any) {
        console.error('❌ Error updating app version:', error);
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'App version not found' });
        }
        return res.status(500).json({ error: 'Error updating app version' });
      }
    }

    // DELETE app version (admin)
    if (path.startsWith('/api/admin/app/versions/') && method === 'DELETE' && !path.includes('/upload')) {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const id = path.split('/api/admin/app/versions/')[1];
        await db.appVersion.delete({
          where: { id },
        });

        return res.status(200).json({ message: 'App version deleted successfully' });
      } catch (error: any) {
        console.error('❌ Error deleting app version:', error);
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'App version not found' });
        }
        return res.status(500).json({ error: 'Error deleting app version' });
      }
    }

    // GET signed upload URL for APK (admin) - retorna URL assinada para upload direto
    if (path.startsWith('/api/admin/app/versions/') && path.endsWith('/upload-url') && method === 'GET') {
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const id = path.split('/api/admin/app/versions/')[1].replace('/upload-url', '');
        const cloudinaryInstance = getCloudinary();
        
        if (!cloudinaryInstance) {
          return res.status(503).json({
            error: 'Cloudinary não configurado',
          });
        }

        // Gerar signed upload URL para upload direto do frontend
        const timestamp = Math.round(new Date().getTime() / 1000);
        const publicId = `app_${id}_${timestamp}`;
        
        // Parâmetros para assinatura (todos como strings)
        const params: any = {
          timestamp: timestamp.toString(),
          folder: 'liga-do-bem/app-versions',
          public_id: publicId,
          resource_type: 'raw',
          overwrite: 'true',
        };
        
        // Gerar assinatura
        const signature = cloudinaryInstance.utils.api_sign_request(
          params,
          process.env.CLOUDINARY_API_SECRET || ''
        );

        const uploadUrl = `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/raw/upload`;
        
        return res.status(200).json({
          uploadUrl,
          signature,
          timestamp: params.timestamp,
          publicId,
          folder: params.folder,
          cloudName: process.env.CLOUDINARY_CLOUD_NAME,
          apiKey: process.env.CLOUDINARY_API_KEY,
        });
      } catch (error: any) {
        console.error('❌ Error generating upload URL:', error);
        return res.status(500).json({ error: 'Error generating upload URL' });
      }
    }

    // POST upload APK (admin) - recebe base64 e faz upload para Cloudinary ou retorna URL
    if (path.startsWith('/api/admin/app/versions/') && path.endsWith('/upload') && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '');
        if (!token) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        let isAuthorized = false;
        if (isDemoAdminToken(token)) {
          isAuthorized = true;
        } else {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            if (decoded.role === 'ADMIN') {
              isAuthorized = true;
            }
          } catch {
            isAuthorized = false;
          }
        }
        if (!isAuthorized) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        const id = path.split('/api/admin/app/versions/')[1].replace('/upload', '');
        const { apkBase64, apkUrl, apkSize } = body;

        // Se forneceu URL direta (upload já foi feito no frontend), apenas atualizar no banco
        if (apkUrl) {
          const appVersion = await db.appVersion.update({
            where: { id },
            data: { 
              apkUrl,
              apkSize: apkSize || null,
            },
          });
          console.log('✅ Versão atualizada com APK hospedado:', apkUrl);
          return res.status(200).json({ appVersion, apkUrl });
        }

        // Se forneceu base64, fazer upload para Cloudinary
        if (apkBase64) {
          const cloudinaryInstance = getCloudinary();
          if (!cloudinaryInstance) {
            return res.status(503).json({
              error: 'Cloudinary não configurado. Use apkUrl para fornecer URL direta do APK.',
            });
          }

          console.log('📦 Iniciando upload do APK para Cloudinary...');
          console.log('📦 Tamanho do base64:', apkBase64.length, 'caracteres');
          
          try {
            const uploadResult = await new Promise((resolve, reject) => {
              cloudinaryInstance.uploader.upload(
                apkBase64,
                {
                  folder: 'liga-do-bem/app-versions',
                  public_id: `app_${id}_${Date.now()}`,
                  overwrite: true,
                  resource_type: 'raw', // APK é arquivo raw, não imagem
                },
                (error: any, result: any) => {
                  if (error) {
                    console.error('❌ Erro no upload do Cloudinary:', error);
                    reject(error);
                  } else {
                    console.log('✅ Upload do Cloudinary concluído:', result.secure_url);
                    resolve(result);
                  }
                }
              );
            });

            const uploadedUrl = (uploadResult as any).secure_url;
            const fileSize = (uploadResult as any).bytes;
            
            console.log('✅ APK hospedado com sucesso:', {
              url: uploadedUrl,
              size: fileSize,
              sizeMB: (fileSize / 1024 / 1024).toFixed(2),
            });

            // Desativar versões anteriores
            const currentVersion = await db.appVersion.findUnique({ where: { id } });
            if (currentVersion?.isMandatory) {
              await db.appVersion.updateMany({
                where: {
                  platform: currentVersion.platform,
                  id: { not: id },
                  isActive: true,
                },
                data: { isActive: false },
              });
            }

            const appVersion = await db.appVersion.update({
              where: { id },
              data: {
                apkUrl: uploadedUrl,
                apkSize: fileSize,
              },
            });

            return res.status(200).json({
              appVersion,
              apkUrl: uploadedUrl,
              apkSize: fileSize,
            });
          } catch (uploadError: any) {
            console.error('❌ Erro ao fazer upload do APK:', uploadError);
            return res.status(500).json({
              error: 'Erro ao fazer upload do APK',
              details: uploadError.message,
            });
          }
        }

        return res.status(400).json({ error: 'apkBase64 ou apkUrl é obrigatório' });
      } catch (error: any) {
        console.error('❌ Error uploading APK:', error);
        return res.status(500).json({ error: 'Error uploading APK' });
      }
    }

    // POST logs from mobile app
    if (path === '/api/logs' && method === 'POST') {
      try {
        const { logs } = body;
        if (Array.isArray(logs)) {
          // Logar os logs recebidos do app
          console.log('📱 Logs recebidos do app:', logs.length, 'logs');
          logs.forEach((log) => {
            const logData = log.data ? (typeof log.data === 'string' ? JSON.parse(log.data) : log.data) : null;
            console.log(`[${log.level.toUpperCase()}] ${log.timestamp} - ${log.message}`, logData || '');
          });
          return res.status(200).json({ message: 'Logs recebidos', count: logs.length });
        }
        return res.status(400).json({ error: 'Invalid logs format' });
      } catch (error: any) {
        console.error('❌ Error processing logs:', error);
        return res.status(500).json({ error: 'Error processing logs' });
      }
    }

    // --- User Profile Endpoints ---
    
    // GET user profile
    if (path === '/api/user/profile' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        console.error('❌ GET /api/user/profile: Database not configured');
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          console.error('❌ GET /api/user/profile: Token não fornecido');
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            console.error('❌ GET /api/user/profile: userId não encontrado no token', decoded);
            return res.status(401).json({ error: 'Token inválido - userId não encontrado' });
          }
          console.log('✅ GET /api/user/profile: Token válido, userId:', userId);
        } catch (e: any) {
          console.error('❌ GET /api/user/profile: Erro ao verificar token', e.message);
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }
        
        // Buscar usuário COM CPF - Usar select explícito para garantir que CPF seja retornado
        let user: any;
        try {
          console.log('🔍 GET /api/user/profile: Buscando usuário no banco, userId:', userId);
          
          // PRIMEIRO: Buscar com select explícito incluindo CPF
          // Tentar buscar com todas as colunas, mas tratar erro se algumas não existirem
          try {
            user = await db.user.findUnique({
              where: { id: userId },
              select: {
                id: true,
                email: true,
                name: true,
                phone: true,
                avatar: true,
                notificationsEnabled: true,
                locationEnabled: true,
                role: true,
                createdAt: true,
                updatedAt: true,
                cpf: true, // Incluir CPF explicitamente
              }
            });
          } catch (selectError: any) {
            // Se colunas notificationsEnabled/locationEnabled não existirem, buscar sem elas
            if (selectError.message?.includes('notificationsEnabled') || 
                selectError.message?.includes('locationEnabled') || 
                selectError.code === 'P2021') {
              console.warn('⚠️ Colunas notificationsEnabled/locationEnabled não existem, buscando sem elas');
              user = await db.user.findUnique({
                where: { id: userId },
                select: {
                  id: true,
                  email: true,
                  name: true,
                  phone: true,
                  avatar: true,
                  role: true,
                  createdAt: true,
                  updatedAt: true,
                  cpf: true,
                }
              });
              // Adicionar valores padrão
              if (user) {
                (user as any).notificationsEnabled = true;
                (user as any).locationEnabled = true;
              }
            } else {
              throw selectError;
            }
          }
          
          
          // VERIFICAÇÃO CRÍTICA: Se CPF vier null ou "0", fazer query SQL direta para verificar
          if (!user || user.cpf === null || user.cpf === undefined || user.cpf === '0' || user.cpf === 0) {
            try {
              const sqlResult: any[] = await db.$queryRaw`
                SELECT id, email, name, cpf
                FROM "users"
                WHERE id = ${userId}
                LIMIT 1
              `;
              
              if (sqlResult && sqlResult.length > 0) {
                const sqlUser = sqlResult[0];
                
                // Se SQL retornou CPF válido, usar esse valor
                if (sqlUser.cpf && sqlUser.cpf !== null && sqlUser.cpf !== undefined && 
                    sqlUser.cpf !== '0' && sqlUser.cpf !== 0 && String(sqlUser.cpf).trim() !== '0') {
                  if (user) {
                    user.cpf = sqlUser.cpf;
                  } else {
                    // Se user não existir, criar objeto mínimo
                    user = {
                      id: sqlUser.id,
                      email: sqlUser.email,
                      name: sqlUser.name,
                      cpf: sqlUser.cpf,
                    };
                  }
                } else {
                }
              }
            } catch (sqlError: any) {
              console.warn('⚠️ GET /api/user/profile: Erro ao fazer query SQL direta:', sqlError.message);
            }
          }
          
        } catch (error: any) {
          // Se coluna CPF ou outras colunas não existirem, buscar sem elas
          if (error.message?.includes('cpf') || 
              error.message?.includes('notificationsEnabled') || 
              error.message?.includes('locationEnabled') || 
              error.code === 'P2021') {
            console.warn('⚠️ Algumas colunas não existem, buscando sem elas');
            try {
              user = await db.user.findUnique({
                where: { id: userId },
                select: {
                  id: true,
                  email: true,
                  name: true,
                  phone: true,
                  avatar: true,
                  role: true,
                  createdAt: true,
                  updatedAt: true,
                }
              });
              // Adicionar valores padrão para colunas que não existem
              if (user) {
                (user as any).cpf = null;
                (user as any).notificationsEnabled = true;
                (user as any).locationEnabled = true;
              }
            } catch (retryError: any) {
              console.error('❌ GET /api/user/profile: Erro ao buscar usuário (retry):', retryError);
              throw retryError;
            }
          } else {
            console.error('❌ GET /api/user/profile: Erro ao buscar usuário:', error);
            throw error;
          }
        }
        
        if (!user) {
          console.error('❌ GET /api/user/profile: Usuário não encontrado, userId:', userId);
          return res.status(404).json({ error: 'Usuário não encontrado' });
        }
        
        // Processar CPF - SIMPLIFICADO: apenas limpar formatação e retornar números
        let cpfValue = user.cpf;
        
        
        // IMPORTANTE: Tratar explicitamente "0" como inválido ANTES de qualquer processamento
        if (cpfValue === '0' || cpfValue === 0 || String(cpfValue).trim() === '0') {
          cpfValue = null;
        }
        // Se CPF existe e não é "0", limpar formatação e retornar apenas números
        else if (cpfValue !== null && cpfValue !== undefined && cpfValue !== '') {
          const cpfStr = String(cpfValue).trim();
          const cpfNumbers = cpfStr.replace(/\D/g, ''); // Remove tudo que não é dígito
          
          
          // Se após limpar formatação ficou vazio, só zeros, ou apenas "0", retornar null
          if (cpfNumbers === '' || cpfNumbers === '0' || cpfNumbers === '00000000000') {
            cpfValue = null;
          } else {
            // Retornar apenas números (mesmo que não tenha 11 dígitos)
            cpfValue = cpfNumbers;
          }
        } else {
          cpfValue = null;
        }
        
        
        // GARANTIR que cpfValue nunca seja "0" na resposta final
        if (cpfValue === '0' || cpfValue === 0 || String(cpfValue).trim() === '0') {
          cpfValue = null;
        }
        
        // Serializar datas corretamente e garantir que todos os campos sejam JSON-safe
        const userResponse = {
          id: user.id,
          email: user.email || '',
          name: user.name || '',
          phone: user.phone || null,
          avatar: user.avatar || null,
          notificationsEnabled: user.notificationsEnabled ?? true,
          locationEnabled: user.locationEnabled ?? true,
          role: user.role || 'MEMBER',
          createdAt: user.createdAt instanceof Date ? user.createdAt.toISOString() : (user.createdAt || new Date().toISOString()),
          updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : (user.updatedAt || new Date().toISOString()),
          cpf: cpfValue, // Retornar CPF processado (null se inválido)
        };
        
        // Log do CPF e resposta completa
        console.log('📋 GET /api/user/profile: Resposta preparada:', {
          id: userResponse.id,
          email: userResponse.email,
          name: userResponse.name,
          phone: userResponse.phone,
          cpf: userResponse.cpf,
          cpfType: typeof userResponse.cpf,
        });
        
        // Retornar usuário serializado
        return res.status(200).json(userResponse);
      } catch (error: any) {
        console.error('❌ Erro ao buscar perfil:', error);
        console.error('❌ Erro detalhado:', {
          message: error?.message,
          code: error?.code,
          name: error?.name,
          stack: error?.stack?.substring(0, 200),
        });
        return res.status(500).json({ 
          error: 'Erro interno do servidor',
          details: process.env.NODE_ENV === 'development' ? error?.message : undefined
        });
      }
    }

    // PUT user profile
    if (path === '/api/user/profile' && method === 'PUT') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        // Verificar token em múltiplos lugares (header Authorization ou x-auth-token)
        const token = req.headers?.authorization?.replace('Bearer ', '') || 
                     req.headers?.['x-auth-token'] || 
                     req.headers?.['authorization']?.replace('Bearer ', '') ||
                     null;
        
        if (!token) {
          console.error('❌ PUT /api/user/profile: Token não fornecido');
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) {
            console.error('❌ PUT /api/user/profile: userId não encontrado no token', decoded);
            return res.status(401).json({ error: 'Token inválido - userId não encontrado' });
          }
        } catch (e: any) {
          console.error('❌ PUT /api/user/profile: Erro ao verificar token', e.message);
          return res.status(401).json({ error: 'Token inválido ou expirado' });
        }
        
        const { name, phone, cpf, avatar } = body;
        
        const updateData: any = {};
        if (name && name.trim()) {
          updateData.name = name.trim();
        }
        if (phone !== undefined) {
          updateData.phone = phone ? phone.trim() : null;
        }
        
        // CPF: pode ser informado quando não existe (ou o atual é inválido); depois não muda
        if (cpf !== undefined && cpf !== null && String(cpf).trim() !== '') {
          const currentRows: any[] = await db.$queryRawUnsafe(`SELECT cpf FROM users WHERE id = $1`, userId);
          const current = String(currentRows[0]?.cpf || '').replace(/\D/g, '');
          const check = checkCpf(cpf);
          if (!check.ok) {
            return res.status(400).json({ error: check.error, field: 'cpf', code: check.code });
          }
          if (current && isValidCpfStrict(current)) {
            if (current !== check.digits) {
              return res.status(403).json({
                error: 'CPF não pode ser alterado após o cadastro. Esta medida previne fraudes. Fale com a Liga se precisar corrigir.',
                field: 'cpf',
                code: 'CPF_LOCKED',
              });
            }
          } else {
            if (await cpfInUse(db, check.digits, userId)) {
              return res.status(400).json({ error: 'Este CPF já está em outra conta. Fale com a Liga.', field: 'cpf', code: 'CPF_TAKEN' });
            }
            updateData.cpf = check.digits;
          }
        }
        if (avatar !== undefined) {
          updateData.avatar = avatar ? avatar.trim() : null;
        }
        
        console.log('🔄 PUT /api/user/profile: Atualizando perfil', { userId, updateData });
        
        // Tentar atualizar com cpf, mas tratar erro se coluna não existir
        let updatedUser;
        try {
          updatedUser = await db.user.update({
            where: { id: userId },
            data: updateData,
            select: {
              id: true,
              email: true,
              name: true,
              phone: true,
              cpf: true,
              avatar: true,
              notificationsEnabled: true,
              locationEnabled: true,
              role: true,
            }
          });
        } catch (error: any) {
          // Se erro for relacionado a colunas não existirem, atualizar sem elas
          if (error.message?.includes('cpf') || error.message?.includes('notificationsEnabled') || error.message?.includes('locationEnabled') || error.code === 'P2021' || error.code === 'P2002') {
            console.warn('⚠️ Algumas colunas não existem ainda, atualizando sem elas');
            // Remover campos que não existem do updateData
            const { cpf: _, notificationsEnabled: __, locationEnabled: ___, ...updateDataWithoutNewFields } = updateData;
            updatedUser = await db.user.update({
              where: { id: userId },
              data: updateDataWithoutNewFields,
              select: {
                id: true,
                email: true,
                name: true,
                phone: true,
                avatar: true,
                role: true,
              }
            });
            // Adicionar campos como null/default na resposta
            (updatedUser as any).cpf = null;
            (updatedUser as any).notificationsEnabled = true;
            (updatedUser as any).locationEnabled = true;
          } else {
            throw error;
          }
        }
        
        console.log('✅ PUT /api/user/profile: Perfil atualizado com sucesso', updatedUser.id);
        
        return res.status(200).json({
          message: 'Perfil atualizado com sucesso',
          user: updatedUser
        });
      } catch (error: any) {
        console.error('❌ Erro ao atualizar perfil:', error);
        // Se for erro do Prisma, retornar mensagem mais específica
        if (error.code === 'P2002') {
          return res.status(400).json({ error: 'CPF já cadastrado para outro usuário' });
        }
        if (error.code === 'P2025') {
          return res.status(404).json({ error: 'Usuário não encontrado' });
        }
        return res.status(500).json({ error: error?.message || 'Erro interno do servidor' });
      }
    }

    // GET PIX donation info (public)
    // Chave pública de cartão para doações sem login (site). É uma chave PÚBLICA RSA:
    // só serve para criptografar; apenas o PagBank consegue abrir o resultado.
    if (path === '/api/donations/card-public-key' && method === 'GET') {
      if (!paymentsReady()) {
        return res.status(503).json({ error: 'Pagamentos ainda não configurados.' });
      }
      try {
        return res.status(200).json({ publicKey: await gatewayCardPublicKey(), ...paymentsInfo() });
      } catch (e: any) {
        console.error('❌ PagBank public key (doação):', e?.payload || e?.message);
        return res.status(502).json({ error: 'Não foi possível obter a chave de criptografia do cartão.' });
      }
    }

    // Como a ONG cobra (gateway, cartão na página do gateway ou no app, valor mínimo). Público.
    if (path === '/api/payments/config' && method === 'GET') {
      return res.status(200).json(paymentsInfo());
    }

    // ===== Doações (Asaas ou PagBank: PIX, boleto e cartão) — confirmação automática =====
    if (path === '/api/donations/checkout' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      if (!paymentsReady()) {
        return res.status(503).json({ error: 'Pagamentos ainda não configurados.' });
      }
      try {
        const amount = Math.round(Number(String(body?.amount ?? '').replace(',', '.')) * 100) / 100;
        const minDonation = paymentsInfo().minAmountCents / 100;
        if (!Number.isFinite(amount) || amount < minDonation) {
          return res.status(400).json({ error: `O valor mínimo para doar é ${minDonation.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}.` });
        }
        if (amount > 100000) {
          return res.status(400).json({ error: 'Valor máximo por doação: R$ 100.000,00' });
        }
        const payMethod = String(body?.method || 'PIX').toUpperCase();
        if (!['PIX', 'BOLETO', 'CREDIT_CARD'].includes(payMethod)) {
          return res.status(400).json({ error: 'Forma de pagamento inválida. Use PIX, BOLETO ou CREDIT_CARD.' });
        }
        // Doação para uma vaquinha específica (ex.: cirurgia de um animal)
        let campaign: any = null;
        if (body?.campaignId) {
          try {
            campaign = await campaignForDonation(db, String(body.campaignId));
          } catch (e: any) {
            return res.status(e?.status || 500).json({ error: e?.message || 'Campanha indisponível', code: e?.code || null });
          }
        }
        const hostedCard = paymentsInfo().hostedCard;
        if (payMethod === 'CREDIT_CARD' && !hostedCard && !body?.card?.encrypted) {
          return res.status(400).json({
            error: 'Atualize o aplicativo para doar com cartão com segurança.',
            code: 'CARD_ENCRYPTION_REQUIRED',
          });
        }

        // Login é opcional (o site aceita doação sem conta).
        let userId: string | null = null;
        let user: any = null;
        if (extractBearerToken(req)) {
          try {
            userId = decodeAuthUser(req).userId;
            const rows: any[] = await db.$queryRawUnsafe(
              `SELECT id, name, email, phone FROM users WHERE id = $1 LIMIT 1`,
              userId
            );
            user = rows?.[0] || null;
          } catch (authErr: any) {
            return res.status(401).json({ error: authErr?.message || 'Token inválido' });
          }
        }
        const donorName = String(body?.donor?.name || body?.donorName || user?.name || '').trim();
        const donorEmail = String(body?.donor?.email || body?.donorEmail || user?.email || '').trim().toLowerCase();
        const donorPhone = String(body?.donor?.phone || body?.phone || user?.phone || '').trim() || null;
        if (donorName.length < 3 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(donorEmail)) {
          return res.status(400).json({ error: 'Informe nome e e-mail válidos para emitir o pagamento.' });
        }
        const taxId = String(body?.cpf || '').replace(/\D/g, '');
        if (taxId.length !== 11 && taxId.length !== 14) {
          return res.status(400).json({ error: 'CPF necessário para gerar o pagamento.', code: 'CPF_REQUIRED' });
        }
        let address: any = null;
        if (payMethod === 'BOLETO') {
          const norm = normalizeBoletoAddress(body?.address);
          if (norm.error) return res.status(400).json({ error: norm.error, code: 'ADDRESS_REQUIRED' });
          address = norm.address;
        }

        // Proteção contra abuso (endpoint público): até 5 doações pendentes por e-mail em 15 min.
        const recentRows: any[] = await db.$queryRawUnsafe(
          `SELECT COUNT(*)::int AS c FROM donations
           WHERE lower("donorEmail") = $1 AND status = 'PENDING' AND "createdAt" > NOW() - INTERVAL '15 minutes'`,
          donorEmail
        );
        if ((recentRows?.[0]?.c || 0) >= 5) {
          return res.status(429).json({ error: 'Muitas doações pendentes. Pague uma das anteriores ou aguarde alguns minutos.' });
        }

        const isAnonymous = !!body?.isAnonymous;
        const descParts: string[] = [];
        if (body?.recurring) descParts.push('Doação mensal (intenção)');
        if (campaign) descParts.push(`Vaquinha: ${campaign.title}`.slice(0, 120));
        if (body?.description) descParts.push(String(body.description).slice(0, 180));
        const description = descParts.join(' — ') || 'Doação pelo app';

        const crypto = require('crypto');
        const donationId = crypto.randomUUID();
        const paymentId = crypto.randomUUID();
        await db.$executeRawUnsafe(
          `INSERT INTO donations
            (id, "userId", amount, method, status, "transactionId", description, "isAnonymous",
             "donorName", "donorEmail", "createdAt", "updatedAt"${campaign ? ', "campaignId"' : ''})
           VALUES ($1, $2, $3, $4::"PaymentMethod", 'PENDING', $5, $6, $7, $8, $9, NOW(), NOW()${campaign ? ', $10' : ''})`,
          donationId, userId, amount, payMethod, paymentId, description, isAnonymous,
          donorName, donorEmail, ...(campaign ? [campaign.id] : [])
        );

        const apiBase = process.env.API_PUBLIC_URL || process.env.BACKEND_URL || 'https://nova-versao-liga-do-bem.vercel.app';
        let order;
        try {
          order = await createGatewayOrder({
            referenceId: `DON-${paymentId.slice(0, 8)}`,
            amountCents: Math.round(amount * 100),
            description: campaign
              ? `Vaquinha: ${campaign.title}`.slice(0, 60)
              : `Doação — ${(await currentOrgNames(db)).legal}`,
            customer: { name: donorName, email: donorEmail, taxId, phone: donorPhone },
            method: payMethod as any,
            notificationUrl: gatewayNotificationUrl(apiBase),
            card: payMethod === 'CREDIT_CARD' && !hostedCard
              ? { encrypted: body.card.encrypted, holderName: body.card.holderName || donorName }
              : undefined,
            installments: 1,
            address,
            instructionLines: [`Doação para a ${(await currentOrgNames(db)).legal}`, 'Obrigado por ajudar os animais!'],
          });
        } catch (e: any) {
          console.error('❌ Gateway doação:', e?.payload || e?.message);
          await db.$executeRawUnsafe(
            `UPDATE donations SET status = 'REJECTED', "updatedAt" = NOW() WHERE id = $1`,
            donationId
          );
          return res.status(e?.status === 400 ? 400 : 502).json({ error: e?.message || 'Falha ao gerar o pagamento', code: e?.code || null });
        }

        const immediatePaid = isPaidStatus(order.chargeStatus);
        const declined = isDeclinedStatus(order.chargeStatus);
        await db.$executeRawUnsafe(
          `INSERT INTO payments
            (id, amount, description, type, status, gateway, "gatewayId", "paymentUrl", "qrCode",
             "expiresAt", "gatewayData", "userEmail", "userName", "userPhone", "userId",
             method, "pixCopyPaste", "boletoUrl", "boletoBarcode", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, 'DONATION', $4::"PaymentStatus", $18, $5, $6, $7,
             $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, NOW(), NOW())`,
          paymentId, amount, description, declined ? 'REJECTED' : 'PENDING', order.id,
          order.paymentLink || order.boletoUrl || null, order.pixQrImage || null,
          order.pixExpiration ? new Date(order.pixExpiration) : null,
          JSON.stringify({ ...(order.raw || {}), donationId, splitFeeCents: order.splitFeeCents || 0 }),
          donorEmail, donorName, donorPhone, userId, payMethod,
          order.pixCopyPaste || null, order.boletoUrl || null,
          order.boletoFormattedBarcode || order.boletoBarcode || null,
          order.gateway
        );

        let status = declined ? 'REJECTED' : 'PENDING';
        if (immediatePaid) {
          await approveDonationFromPayment(db, paymentId);
          status = 'APPROVED';
        } else if (declined) {
          await db.$executeRawUnsafe(`UPDATE donations SET status = 'REJECTED', "updatedAt" = NOW() WHERE id = $1`, donationId);
        }

        return res.status(200).json({
          donation: { id: donationId, amount, status, method: payMethod, campaignId: campaign?.id || null },
          payment: {
            id: paymentId,
            status,
            method: payMethod,
            amount,
            pixCopyPaste: order.pixCopyPaste || null,
            pixQrImage: order.pixQrImage || null,
            pixExpiration: order.pixExpiration || null,
            boletoUrl: order.boletoUrl || null,
            boletoBarcode: order.boletoFormattedBarcode || order.boletoBarcode || null,
            paymentUrl: order.paymentLink || null,
            gateway: order.gateway,
          },
          message: status === 'APPROVED'
            ? 'Doação confirmada! Muito obrigado.'
            : status === 'REJECTED'
              ? 'Pagamento recusado pelo emissor do cartão.'
              : payMethod === 'CREDIT_CARD' && order.paymentLink
                ? HOSTED_CARD_MESSAGE
              : payMethod === 'PIX'
                ? 'PIX gerado. A confirmação é automática assim que você pagar.'
                : 'Boleto gerado. A confirmação acontece após a compensação (1 a 3 dias úteis).',
        });
      } catch (error: any) {
        console.error('❌ Erro no checkout de doação:', error);
        return res.status(500).json({ error: 'Erro ao iniciar a doação', detail: error?.message });
      }
    }

    // Status de uma doação paga pelo PagBank. Público pelo id (UUID não adivinhável), sem dados pessoais.
    if (path.startsWith('/api/donations/payments/') && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      const paymentId = path.split('/api/donations/payments/')[1]?.split('/')[0] || '';
      if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return res.status(400).json({ error: 'id inválido' });
      try {
        const load = async () => {
          const rows: any[] = await db.$queryRawUnsafe(
            `SELECT id, status, method, amount, "gatewayId", "pixCopyPaste", "qrCode", "boletoUrl", "boletoBarcode", "paidAt"
             FROM payments WHERE id = $1 AND type = 'DONATION' LIMIT 1`,
            paymentId
          );
          return rows?.[0];
        };
        let p = await load();
        if (!p) return res.status(404).json({ error: 'Doação não encontrada' });
        if (p.status === 'PENDING' && p.gatewayId) {
          try {
            await syncPaymentFromGateway(db, p.id);
            p = await load();
          } catch (e) {
            console.warn('⚠️ Sync doação falhou:', (e as any)?.message);
          }
        }
        return res.status(200).json({
          payment: {
            id: p.id,
            status: p.status,
            method: p.method,
            amount: Number(p.amount),
            pixCopyPaste: p.pixCopyPaste,
            pixQrImage: p.qrCode,
            boletoUrl: p.boletoUrl,
            boletoBarcode: p.boletoBarcode,
            paidAt: p.paidAt,
          },
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao consultar doação' });
      }
    }

    if (path === '/api/donations/pix-info' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const configs = await db.systemConfig.findMany({
          where: {
            key: { in: ['donation.pixKey', 'donation.pixHolderName', 'donation.pixCity'] },
          },
        });
        const map: Record<string, string> = {};
        for (const c of configs) map[c.key] = c.value;

        const pixKey = map['donation.pixKey'] || '';
        if (!pixKey) {
          return res.status(503).json({
            error: 'Chave PIX ainda não configurada. Contate a Liga do Bem.',
          });
        }

        return res.status(200).json({
          pixKey,
          holderName: map['donation.pixHolderName'] || 'Liga do Bem Botucatu',
          city: map['donation.pixCity'] || 'Botucatu',
        });
      } catch (error: any) {
        console.error('❌ Erro ao buscar info PIX:', error);
        return res.status(500).json({ error: 'Erro ao buscar dados do PIX' });
      }
    }

    // POST create donation
    if (path === '/api/donations' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { amount, method, description, isAnonymous, donorName, donorEmail, recurring } = body || {};
        const parsedAmount = parseFloat(amount);

        if (!parsedAmount || Number.isNaN(parsedAmount) || parsedAmount <= 0) {
          return res.status(400).json({ error: 'Informe um valor válido para doar' });
        }
        if (parsedAmount > 100000) {
          return res.status(400).json({ error: 'Valor máximo por doação: R$ 100.000,00' });
        }

        const allowedMethods = ['PIX', 'CREDIT_CARD', 'BANK_TRANSFER', 'CASH', 'OTHER'];
        const paymentMethod = (method || 'PIX').toString().toUpperCase();
        if (!allowedMethods.includes(paymentMethod)) {
          return res.status(400).json({ error: 'Forma de pagamento inválida' });
        }

        // Por enquanto só PIX está operacional no app
        if (paymentMethod !== 'PIX') {
          return res.status(400).json({
            error: 'No momento só aceitamos doações via PIX. Cartão e boleto em breve.',
          });
        }

        let userId: string | null = null;
        let userName: string | null = null;
        let userEmail: string | null = null;
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (token) {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            userId = decoded.userId || decoded.id || null;
            if (userId) {
              const user = await db.user.findUnique({
                where: { id: userId },
                select: { name: true, email: true },
              });
              userName = user?.name || null;
              userEmail = user?.email || null;
            }
          } catch {
            // Token inválido: doação anônima/sem vínculo
            userId = null;
          }
        }

        if (isAnonymous && (!donorName || !donorEmail)) {
          return res.status(400).json({
            error: 'Para doações anônimas, nome e e-mail são obrigatórios',
          });
        }

        const descParts: string[] = [];
        if (recurring) descParts.push('Doação mensal (intenção)');
        if (description) descParts.push(String(description).slice(0, 180));
        const finalDescription = descParts.join(' — ') || 'Doação via app';

        const donation = await db.donation.create({
          data: {
            userId,
            amount: parsedAmount,
            method: paymentMethod as any,
            description: finalDescription,
            isAnonymous: !!isAnonymous,
            donorName: isAnonymous ? donorName : null,
            donorEmail: isAnonymous ? donorEmail : null,
            status: 'PENDING',
          },
        });

        const configs = await db.systemConfig.findMany({
          where: {
            key: { in: ['donation.pixKey', 'donation.pixHolderName', 'donation.pixCity'] },
          },
        });
        const map: Record<string, string> = {};
        for (const c of configs) map[c.key] = c.value;
        const pixKey = map['donation.pixKey'] || '';

        if (!pixKey) {
          return res.status(503).json({
            error: 'Chave PIX ainda não configurada. Contate a Liga do Bem.',
            donation: {
              id: donation.id,
              amount: donation.amount,
              method: donation.method,
              status: donation.status,
            },
          });
        }

        return res.status(201).json({
          message: 'Doação criada. Realize o PIX e confirme o pagamento.',
          donation: {
            id: donation.id,
            amount: parseFloat(donation.amount.toString()),
            method: donation.method,
            status: donation.status,
            description: donation.description,
            createdAt: donation.createdAt,
          },
          pix: {
            key: pixKey,
            holderName: map['donation.pixHolderName'] || 'Liga do Bem Botucatu',
            city: map['donation.pixCity'] || 'Botucatu',
            amount: parsedAmount,
            copyPaste: pixKey,
          },
          donor: {
            name: isAnonymous ? donorName : userName,
            email: isAnonymous ? donorEmail : userEmail,
          },
        });
      } catch (error: any) {
        console.error('❌ Erro ao criar doação:', error);
        return res.status(500).json({ error: 'Erro ao criar doação. Tente novamente.' });
      }
    }

    // POST confirm donation payment (user confirms PIX was sent)
    if (path === '/api/donations/confirm' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const { donationId } = body || {};
        if (!donationId) {
          return res.status(400).json({ error: 'ID da doação é obrigatório' });
        }

        const donation = await db.donation.findUnique({ where: { id: donationId } });
        if (!donation) {
          return res.status(404).json({ error: 'Doação não encontrada' });
        }

        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (donation.userId) {
          if (!token) {
            return res.status(401).json({ error: 'Token de autenticação necessário' });
          }
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            const userId = decoded.userId || decoded.id;
            if (userId !== donation.userId) {
              return res.status(403).json({ error: 'Acesso negado a esta doação' });
            }
          } catch {
            return res.status(401).json({ error: 'Token inválido' });
          }
        }

        if (donation.status === 'APPROVED') {
          return res.status(200).json({
            message: 'Doação já confirmada',
            donation: {
              id: donation.id,
              amount: parseFloat(donation.amount.toString()),
              status: donation.status,
              method: donation.method,
            },
          });
        }

        if (donation.status !== 'PENDING') {
          return res.status(400).json({
            error: `Não é possível confirmar doação com status ${donation.status}`,
          });
        }

        // Usuário declara que pagou; permanece PENDING até o admin aprovar
        const updated = await db.donation.update({
          where: { id: donationId },
          data: {
            status: 'PENDING',
            transactionId: donation.transactionId || `PIX_CLAIMED_${Date.now()}`,
          },
        });

        return res.status(200).json({
          message: 'Pagamento informado! A Liga do Bem vai confirmar e liberar no seu histórico.',
          donation: {
            id: updated.id,
            amount: parseFloat(updated.amount.toString()),
            status: updated.status,
            method: updated.method,
            transactionId: updated.transactionId,
          },
          awaitingAdmin: true,
        });
      } catch (error: any) {
        console.error('❌ Erro ao confirmar doação:', error);
        return res.status(500).json({ error: 'Erro ao confirmar doação' });
      }
    }

    // GET admin donations (+ stats)
    if (path === '/api/admin/donations' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let isAuthorized = isDemoAdminToken(token);
        if (!isAuthorized) {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            isAuthorized = decoded.role === 'ADMIN';
          } catch { /* ignore */ }
        }
        if (!isAuthorized) return res.status(401).json({ error: 'Invalid token' });

        const statusRaw = (req.query?.status || '').toString().toUpperCase();
        const status = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED'].includes(statusRaw) ? statusRaw : '';
        const page = Math.max(1, parseInt(String(req.query?.page || '1'), 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query?.limit || '20'), 10) || 20));
        const offset = (page - 1) * limit;

        const whereSql = status ? `WHERE d.status = $1` : '';
        const params: any[] = status ? [status] : [];

        const countRows: any[] = await db.$queryRawUnsafe(
          `SELECT COUNT(*)::int AS total FROM donations d ${whereSql}`,
          ...params
        );
        const total = countRows?.[0]?.total || 0;

        const listParams = status ? [status, limit, offset] : [limit, offset];
        const limitIdx = status ? 2 : 1;
        const offsetIdx = status ? 3 : 2;

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT d.id, d.amount, d.method, d.status, d.description, d."isAnonymous",
                  d."donorName", d."donorEmail", d."transactionId", d."createdAt",
                  u.id AS user_id, u.name AS user_name, u.email AS user_email
           FROM donations d
           LEFT JOIN users u ON u.id = d."userId"
           ${whereSql}
           ORDER BY d."createdAt" DESC
           LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          ...listParams
        );

        const donations = (rows || []).map((d) => ({
          id: d.id,
          amount: parseFloat(d.amount?.toString?.() || '0'),
          method: d.method,
          type: 'DONATION',
          status: d.status,
          description: d.description,
          isAnonymous: d.isAnonymous,
          donorName: d.donorName,
          donorEmail: d.donorEmail,
          transactionId: d.transactionId,
          gateway: d.method || 'PIX',
          createdAt: d.createdAt,
          user: d.user_id
            ? { id: d.user_id, name: d.user_name, email: d.user_email }
            : null,
          userName: d.donorName || d.user_name || null,
        }));

        const statsRows: any[] = await db.$queryRawUnsafe(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN amount ELSE 0 END), 0) AS total_revenue,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND "createdAt" >= date_trunc('month', NOW()) THEN amount ELSE 0 END), 0) AS monthly_revenue,
             COUNT(*)::int AS total_transactions,
             COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_payments
           FROM donations`
        );

        return res.status(200).json({
          donations,
          payments: donations,
          total,
          pagination: {
            page,
            limit,
            pages: Math.max(1, Math.ceil(total / limit)),
            total,
          },
          stats: {
            totalRevenue: parseFloat(statsRows?.[0]?.total_revenue?.toString?.() || '0'),
            monthlyRevenue: parseFloat(statsRows?.[0]?.monthly_revenue?.toString?.() || '0'),
            totalTransactions: statsRows?.[0]?.total_transactions || 0,
            pendingPayments: statsRows?.[0]?.pending_payments || 0,
          },
        });
      } catch (error: any) {
        console.error('❌ Admin donations error:', error);
        return res.status(500).json({ error: 'Erro ao listar doações', detail: error?.message });
      }
    }

    // POST admin donation status
    if (path === '/api/admin/donations/status' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let isAuthorized = isDemoAdminToken(token);
        if (!isAuthorized) {
          try {
            const decoded: any = jwt.verify(token, JWT_SECRET);
            isAuthorized = decoded.role === 'ADMIN';
          } catch { /* ignore */ }
        }
        if (!isAuthorized) return res.status(401).json({ error: 'Invalid token' });

        const donationId = body?.donationId;
        const status = (body?.status || '').toString().toUpperCase();
        if (!donationId || !['APPROVED', 'REJECTED', 'CANCELLED', 'PENDING'].includes(status)) {
          return res.status(400).json({ error: 'donationId e status válidos são obrigatórios' });
        }

        await db.$executeRawUnsafe(
          `UPDATE donations
           SET status = $1::"PaymentStatus",
               "transactionId" = CASE
                 WHEN $1 = 'APPROVED' THEN COALESCE("transactionId", $2)
                 ELSE "transactionId"
               END,
               "updatedAt" = NOW()
           WHERE id = $3`,
          status,
          `ADMIN_${Date.now()}`,
          donationId
        );

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT id, amount, method, status, "transactionId", "createdAt" FROM donations WHERE id = $1`,
          donationId
        );

        return res.status(200).json({
          message: `Doação marcada como ${status}`,
          donation: rows?.[0] || null,
        });
      } catch (error: any) {
        console.error('❌ Admin donation status error:', error);
        return res.status(500).json({ error: 'Erro ao atualizar doação', detail: error?.message });
      }
    }

    // ========== ADMIN NOTIFICATIONS ==========
    if (path === '/api/notifications/admin/stats' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const stats: any[] = await db.$queryRawUnsafe(
          `SELECT
             (SELECT COUNT(*)::int FROM device_tokens WHERE "isActive" = true) AS "activeDeviceTokens",
             (SELECT COUNT(*)::int FROM notifications) AS "totalNotifications",
             (SELECT COUNT(*)::int FROM notifications WHERE "sentAt" >= NOW() - INTERVAL '1 day') AS "notificationsToday",
             (SELECT COUNT(*)::int FROM notifications WHERE "isRead" = false) AS "unreadNotifications"`
        );
        return res.status(200).json({
          activeDeviceTokens: stats?.[0]?.activeDeviceTokens || 0,
          totalNotifications: stats?.[0]?.totalNotifications || 0,
          notificationsToday: stats?.[0]?.notificationsToday || 0,
          unreadNotifications: stats?.[0]?.unreadNotifications || 0,
        });
      } catch (error: any) {
        console.error('❌ Admin notif stats:', error);
        return res.status(500).json({ error: 'Erro ao carregar estatísticas', detail: error?.message });
      }
    }

    if (path === '/api/admin/notifications' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT n.id, n.title, n.message, n.type, n."isRead", n."sentAt",
                  u.name AS user_name, u.email AS user_email
           FROM notifications n
           LEFT JOIN users u ON u.id = n."userId"
           ORDER BY n."sentAt" DESC
           LIMIT 100`
        );
        return res.status(200).json({
          notifications: (rows || []).map((n) => ({
            id: n.id,
            title: n.title,
            body: n.message,
            type: n.type,
            isRead: n.isRead,
            sentAt: n.sentAt,
            userName: n.user_name,
            userEmail: n.user_email,
          })),
          total: rows?.length || 0,
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao listar notificações', detail: error?.message });
      }
    }

    const isAdminNotifSend =
      method === 'POST' &&
      (path === '/api/notifications/admin/send-to-all' ||
        path === '/api/notifications/admin/send-to-role' ||
        path === '/api/notifications/admin/send-payment-reminder' ||
        path === '/api/notifications/admin/send-event' ||
        path === '/api/admin/notifications/send');

    if (isAdminNotifSend) {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const title = (body?.title || '').toString().trim();
        const message = (body?.body || body?.message || '').toString().trim();
        if (!title || !message) {
          return res.status(400).json({ error: 'Título e mensagem são obrigatórios', message: 'Título e mensagem são obrigatórios' });
        }

        let notifType = 'GENERAL';
        let userIds: string[] = [];

        if (path.includes('send-payment-reminder')) {
          notifType = 'PAYMENT_REMINDER';
          const targetUserId = body?.targetUserId || body?.userId;
          if (!targetUserId) {
            return res.status(400).json({ error: 'targetUserId é obrigatório', message: 'Informe o usuário' });
          }
          userIds = [String(targetUserId)];
        } else if (path.includes('send-event')) {
          notifType = 'EVENT_REMINDER';
          const eventId = body?.eventId;
          if (eventId) {
            const regs: any[] = await db.$queryRawUnsafe(
              `SELECT DISTINCT "userId" FROM event_registrations WHERE "eventId" = $1`,
              eventId
            );
            userIds = (regs || []).map((r) => r.userId).filter(Boolean);
          }
          if (userIds.length === 0) {
            const all: any[] = await db.$queryRawUnsafe(
              `SELECT id FROM users WHERE "isActive" = true`
            );
            userIds = (all || []).map((u) => u.id);
          }
        } else if (path.includes('send-to-role')) {
          const roleRaw = (body?.role || '').toString().toUpperCase();
          const role =
            roleRaw === 'VOLUNTEERS' || roleRaw === 'VOLUNTEER'
              ? 'VOLUNTEER'
              : roleRaw === 'PARTNERS' || roleRaw === 'PARTNER'
                ? 'PARTNER'
                : roleRaw === 'MEMBERS' || roleRaw === 'MEMBER'
                  ? 'MEMBER'
                  : roleRaw;

          if (role === 'VOLUNTEER') {
            const rows: any[] = await db.$queryRawUnsafe(
              `SELECT DISTINCT "userId" FROM volunteer_works WHERE "isActive" = true`
            );
            userIds = (rows || []).map((r) => r.userId);
            notifType = 'VOLUNTEER_OPPORTUNITY';
          } else if (role === 'PARTNER' || role === 'MEMBER' || role === 'ADMIN') {
            const rows: any[] = await db.$queryRawUnsafe(
              `SELECT id FROM users WHERE "isActive" = true AND role = $1::"UserRole"`,
              role
            );
            userIds = (rows || []).map((r) => r.id);
          } else {
            return res.status(400).json({ error: 'Role inválida', message: 'Role inválida' });
          }
        } else {
          // send-to-all / admin/notifications/send
          const rows: any[] = await db.$queryRawUnsafe(
            `SELECT id FROM users WHERE "isActive" = true`
          );
          userIds = (rows || []).map((r) => r.id);
          notifType = 'GENERAL';
        }

        // Deduplicate
        userIds = [...new Set(userIds.filter(Boolean))];
        if (userIds.length === 0) {
          return res.status(400).json({
            error: 'Nenhum destinatário encontrado',
            message: 'Nenhum destinatário encontrado',
            successCount: 0,
          });
        }

        const dataJson = JSON.stringify(body?.data || { screen: 'Notifications' });
        let successCount = 0;
        for (const userId of userIds) {
          const id = require('crypto').randomUUID();
          try {
            await db.$executeRawUnsafe(
              `INSERT INTO notifications
                (id, "userId", title, message, type, data, "isRead", "sentAt")
               VALUES ($1, $2, $3, $4, $5::"NotificationType", $6::jsonb, false, NOW())`,
              id,
              userId,
              title,
              message,
              notifType,
              dataJson
            );
            successCount += 1;
          } catch (e) {
            console.warn('Falha ao criar notificação para', userId, e);
          }
        }

        let pushAttempted = 0;
        let pushSuccess = 0;
        try {
          const placeholders = userIds.map((_, i) => `$${i + 1}`).join(',');
          // Aparelhos do App Parceiros só recebem o que é enviado "para parceiros".
          const partnerAudience = path.includes('send-to-role') && /PARTNER/i.test(String(body?.role || ''));
          const tokenRows: any[] = await db.$queryRawUnsafe(
            `SELECT DISTINCT token FROM device_tokens
             WHERE "isActive" = true AND "userId" IN (${placeholders})
               ${partnerAudience ? '' : `AND platform <> 'android-partner'`}`,
            ...userIds,
          );
          const tokens = [...new Set((tokenRows || []).map((t) => t.token).filter(Boolean))];
          // Tocar no push abre a tela pedida (ex.: a vaquinha); FCM só aceita textos no data.
          const pushData: Record<string, string> = { type: notifType, screen: 'Notifications' };
          if (body?.data && typeof body.data === 'object') {
            for (const [k, v] of Object.entries(body.data)) {
              if (v != null && ['string', 'number', 'boolean'].includes(typeof v)) pushData[k] = String(v).slice(0, 200);
            }
          }
          // Só pelos aparelhos dos destinatários. Antes ia também para o tópico geral: quem estava
          // nos dois recebia em dobro, e o tópico é de todas as ONGs (vazaria aviso para outra ONG).
          const pushResult = await sendFcmToTokens(tokens, {
            title,
            body: message,
            data: pushData,
          });
          pushAttempted = pushResult.attempted;
          pushSuccess = pushResult.success;
        } catch (pushErr) {
          console.warn('⚠️ Push FCM falhou:', pushErr);
        }

        return res.status(200).json({
          message: 'Notificações criadas com sucesso',
          successCount,
          totalTargets: userIds.length,
          pushAttempted,
          pushSuccess,
        });
      } catch (error: any) {
        console.error('❌ Admin send notification:', error);
        return res.status(500).json({
          error: 'Erro ao enviar notificação',
          message: error?.message || 'Erro ao enviar notificação',
        });
      }
    }

    // ========== ADMIN DISCOUNTS ==========
    if (path === '/api/admin/discounts' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        await ensurePartnerPortalSchema(db);
        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT d.*, p.name AS "partnerName", p.category AS "partnerCategory"
             FROM partner_discounts d JOIN partners p ON p.id = d."partnerId"
            WHERE d."archivedAt" IS NULL
            ORDER BY d."createdAt" DESC LIMIT 200`,
        );
        const discounts = rows.map((r) => ({
          ...formatDiscount(r),
          partnerId: r.partnerId,
          partner: { id: r.partnerId, name: r.partnerName, category: r.partnerCategory },
        }));
        return res.status(200).json({ discounts, total: discounts.length });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao listar descontos' });
      }
    }

    if (
      (path === '/api/admin/discounts' && method === 'POST') ||
      (path.match(/^\/api\/admin\/discounts\/[^/]+$/) && method === 'PUT')
    ) {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        await ensurePartnerPortalSchema(db);
        let current: any = null;
        let partnerId = String(body?.partnerId || '').trim();
        if (method === 'PUT') {
          const id = path.split('/').pop() as string;
          current = (await db.$queryRawUnsafe(`SELECT * FROM partner_discounts WHERE id = $1 AND "archivedAt" IS NULL`, id))?.[0];
          if (!current) return res.status(404).json({ error: 'Desconto não encontrado' });
          partnerId = partnerId || current.partnerId;
        }
        if (!partnerId) return res.status(400).json({ error: 'Escolha o parceiro' });
        const exists: any[] = await db.$queryRawUnsafe(`SELECT id FROM partners WHERE id = $1`, partnerId);
        if (!exists.length) return res.status(400).json({ error: 'Parceiro não encontrado' });
        if (current && partnerId !== current.partnerId) {
          await db.$executeRawUnsafe(`UPDATE partner_discounts SET "partnerId" = $1 WHERE id = $2`, partnerId, current.id);
          current.partnerId = partnerId;
        }
        const r = await saveDiscount(db, partnerId, current, body || {});
        return res.status(r.created ? 201 : 200).json({ message: r.created ? 'Desconto criado' : 'Desconto atualizado', discount: r.discount });
      } catch (error: any) {
        const status = error?.status && error.status < 500 ? error.status : 500;
        return res.status(status).json({ error: error?.message || 'Erro ao salvar desconto' });
      }
    }

    if (path.match(/^\/api\/admin\/discounts\/[^/]+$/) && method === 'DELETE') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const id = path.split('/').pop() as string;
        await ensurePartnerPortalSchema(db);
        // Arquiva: o histórico de validações continua apontando para a promoção
        const n = await db.$executeRawUnsafe(
          `UPDATE partner_discounts SET "archivedAt" = NOW(), "isActive" = false, "updatedAt" = NOW() WHERE id = $1 AND "archivedAt" IS NULL`,
          id,
        );
        if (!n) return res.status(404).json({ error: 'Desconto não encontrado' });
        return res.status(200).json({ message: 'Desconto removido' });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao excluir desconto' });
      }
    }

    // ========== ADMIN MEMBERSHIP PAYMENTS ==========
    if (path === '/api/admin/membership-payments' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const status = String(body?.status || req.query?.status || '').toUpperCase();
        const params: any[] = [];
        let where = `WHERE p.type = 'MEMBERSHIP'`;
        if (status && ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED'].includes(status)) {
          params.push(status);
          where += ` AND p.status = $${params.length}::"PaymentStatus"`;
        }
        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT p.id, p.amount, p.status, p.method, p."planCode", p."planMonths",
                  p.gateway, p."gatewayId", p."userName", p."userEmail", p."userId",
                  p."createdAt", p."paidAt"
           FROM payments p
           ${where}
           ORDER BY p."createdAt" DESC
           LIMIT 200`,
          ...params,
        );
        const statsRows: any[] = await db.$queryRawUnsafe(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN amount ELSE 0 END), 0) AS total_revenue,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND "paidAt" >= date_trunc('month', NOW()) THEN amount ELSE 0 END), 0) AS monthly_revenue,
             COUNT(*) FILTER (WHERE gateway IS DISTINCT FROM 'MANUAL')::int AS total_transactions,
             COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_payments
           FROM payments
           WHERE type = 'MEMBERSHIP'`
        );
        return res.status(200).json({
          payments: (rows || []).map((p) => ({
            id: p.id,
            amount: parseFloat(p.amount?.toString?.() || '0'),
            status: p.status,
            method: p.method,
            planCode: p.planCode,
            planMonths: p.planMonths,
            gateway: p.gateway,
            gatewayId: p.gatewayId,
            userName: p.userName,
            userEmail: p.userEmail,
            userId: p.userId,
            createdAt: p.createdAt,
            paidAt: p.paidAt,
            type: 'MEMBERSHIP',
          })),
          stats: {
            totalRevenue: parseFloat(statsRows?.[0]?.total_revenue?.toString?.() || '0'),
            monthlyRevenue: parseFloat(statsRows?.[0]?.monthly_revenue?.toString?.() || '0'),
            totalTransactions: statsRows?.[0]?.total_transactions || 0,
            pendingPayments: statsRows?.[0]?.pending_payments || 0,
          },
          total: rows?.length || 0,
        });
      } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Erro ao listar pagamentos' });
      }
    }

    // ========== ADMIN MEMBERSHIPS ==========
    if (path === '/api/admin/memberships' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT m.id, m."userId", m."memberId", m.status, m."startDate", m."endDate",
                  m."monthlyFee", m."nextPayment", m."paymentMethod", m."qrCode",
                  u.name AS user_name, u.email AS user_email, u.phone AS user_phone
           FROM memberships m
           LEFT JOIN users u ON u.id = m."userId"
           ORDER BY m."updatedAt" DESC
           LIMIT 200`
        );
        return res.status(200).json({
          memberships: (rows || []).map((m) => ({
            id: m.id,
            userId: m.userId,
            memberId: m.memberId,
            status: m.status,
            startDate: m.startDate,
            endDate: m.endDate,
            monthlyFee: parseFloat(m.monthlyFee?.toString?.() || '24.9'),
            nextPayment: m.nextPayment,
            paymentMethod: m.paymentMethod,
            qrCode: m.qrCode,
            user: { name: m.user_name, email: m.user_email, phone: m.user_phone },
          })),
          total: rows?.length || 0,
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao listar memberships', detail: error?.message });
      }
    }

    if (path === '/api/admin/memberships/renew' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        // Autorização: trava global de admin.
        await ensureMembershipBillingSchema(db);
        let actor: { userId?: string; email?: string } = {};
        try { actor = decodeAuthUser(req); } catch { /* token demo/x-admin-token */ }

        const membershipId = body?.membershipId || body?.id;
        const days = Math.max(1, Math.min(3660, parseInt(String(body?.days || '30'), 10) || 30));
        if (!membershipId) return res.status(400).json({ error: 'membershipId é obrigatório' });

        const outcome = await db.$transaction(async (tx: any) => {
          const rows: any[] = await tx.$queryRawUnsafe(
            `SELECT id, "userId", "endDate" FROM memberships WHERE id = $1 LIMIT 1 FOR UPDATE`,
            membershipId
          );
          const membership = rows?.[0];
          if (!membership) return null;

          const base =
            membership.endDate && new Date(membership.endDate).getTime() > Date.now()
              ? new Date(membership.endDate).getTime()
              : Date.now();
          const newEnd = new Date(base + days * 24 * 60 * 60 * 1000);

          // Lançamento MANUAL de valor zero: deixa a renovação auditável (quem, quando, quantos dias)
          // e faz requirePaidMembership reconhecer a assinatura como legítima.
          const paymentId = require('crypto').randomUUID();
          await tx.$executeRawUnsafe(
            `INSERT INTO payments
              (id, amount, description, type, status, gateway, method, "userId", "membershipId",
               "userEmail", "userName", "paidAt", "membershipAppliedAt", "gatewayData", "createdAt", "updatedAt")
             VALUES ($1, 0, $2, 'MEMBERSHIP', 'APPROVED', 'MANUAL', 'MANUAL', $3, $4,
               (SELECT email FROM users WHERE id = $3), (SELECT name FROM users WHERE id = $3),
               NOW(), NOW(), $5::jsonb, NOW(), NOW())`,
            paymentId,
            `Renovação manual pelo painel (+${days} dias)`,
            membership.userId,
            membership.id,
            JSON.stringify({ source: 'admin', days, adminUserId: actor.userId || null, adminEmail: actor.email || null })
          );

          await tx.$executeRawUnsafe(
            `UPDATE memberships
             SET status = 'ACTIVE', "endDate" = $1, "nextPayment" = $1, "lastPaymentId" = $2, "updatedAt" = NOW()
             WHERE id = $3`,
            newEnd,
            paymentId,
            membership.id
          );
          return { newEnd, paymentId };
        });

        if (!outcome) return res.status(404).json({ error: 'Membership não encontrada' });
        return res.status(200).json({
          message: `Renovada por ${days} dias`,
          endDate: outcome.newEnd,
          manualPaymentId: outcome.paymentId,
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao renovar membership', detail: error?.message });
      }
    }

    if (path === '/api/admin/memberships/status' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const membershipId = body?.membershipId || body?.id;
        const status = (body?.status || '').toString().toUpperCase();
        if (!membershipId || !['ACTIVE', 'INACTIVE', 'PENDING_PAYMENT', 'SUSPENDED'].includes(status)) {
          return res.status(400).json({ error: 'membershipId e status válidos são obrigatórios' });
        }
        await db.$executeRawUnsafe(
          `UPDATE memberships SET status = $1::"MembershipStatus", "updatedAt" = NOW() WHERE id = $2`,
          status,
          membershipId
        );
        return res.status(200).json({ message: `Status atualizado para ${status}` });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao atualizar status', detail: error?.message });
      }
    }

    // ========== ADMIN FINANCIAL REPORTS ==========
    if (path === '/api/admin/financial-reports' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const reports: any[] = await db.$queryRawUnsafe(
          `SELECT id, year, month, type, title, description, income, expenses,
                  "fileUrl", "isPublished", "createdAt", "updatedAt"
           FROM financial_reports
           ORDER BY year DESC, month DESC NULLS LAST
           LIMIT 100`
        );
        const withExpenses = [];
        for (const r of reports || []) {
          const expenses: any[] = await db.$queryRawUnsafe(
            `SELECT id, category, description, amount, "createdAt"
             FROM financial_expenses WHERE "reportId" = $1 ORDER BY "createdAt" DESC`,
            r.id
          );
          withExpenses.push({
            ...r,
            income: parseFloat(r.income?.toString?.() || '0'),
            expenses: parseFloat(r.expenses?.toString?.() || '0'),
            expenseItems: (expenses || []).map((e) => ({
              ...e,
              amount: parseFloat(e.amount?.toString?.() || '0'),
            })),
          });
        }
        return res.status(200).json({ reports: withExpenses, total: withExpenses.length });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao listar relatórios', detail: error?.message });
      }
    }

    if (path === '/api/admin/financial-reports' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const title = (body?.title || '').toString().trim();
        const year = parseInt(String(body?.year || new Date().getFullYear()), 10);
        const month = body?.month != null && body?.month !== '' ? parseInt(String(body.month), 10) : null;
        const type = (body?.type || 'MONTHLY').toString().toUpperCase();
        const income = parseFloat(String(body?.income || '0')) || 0;
        const expenses = parseFloat(String(body?.expenses || '0')) || 0;
        const description = body?.description ? String(body.description) : null;
        const isPublished = !!body?.isPublished;
        if (!title) return res.status(400).json({ error: 'Título é obrigatório' });

        const id = require('crypto').randomUUID();
        await db.$executeRawUnsafe(
          `INSERT INTO financial_reports
            (id, year, month, type, title, description, income, expenses, "isPublished", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4::"ReportType", $5, $6, $7, $8, $9, NOW(), NOW())`,
          id,
          year,
          month,
          type,
          title,
          description,
          income,
          expenses,
          isPublished
        );

        const expenseItems = Array.isArray(body?.expenseItems) ? body.expenseItems : [];
        for (const item of expenseItems) {
          const expId = require('crypto').randomUUID();
          const cat = (item.category || 'OTHER').toString().toUpperCase();
          await db.$executeRawUnsafe(
            `INSERT INTO financial_expenses (id, "reportId", category, description, amount, "createdAt")
             VALUES ($1, $2, $3::"ExpenseCategory", $4, $5, NOW())`,
            expId,
            id,
            cat,
            String(item.description || cat),
            parseFloat(String(item.amount || 0)) || 0
          );
        }

        return res.status(201).json({ message: 'Relatório criado', id });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao criar relatório', detail: error?.message });
      }
    }

    if (path === '/api/admin/financial-reports/publish' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const reportId = body?.reportId || body?.id;
        const isPublished = body?.isPublished !== false;
        if (!reportId) return res.status(400).json({ error: 'reportId é obrigatório' });

        await db.$executeRawUnsafe(
          `UPDATE financial_reports SET "isPublished" = $1, "updatedAt" = NOW() WHERE id = $2`,
          !!isPublished,
          reportId
        );
        return res.status(200).json({
          message: isPublished ? 'Relatório publicado no app' : 'Relatório despublicado',
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao publicar relatório', detail: error?.message });
      }
    }

    // ========== ADMIN VOLUNTEERS ==========
    if (path === '/api/admin/volunteers' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT vw.id, vw."userId", vw.role, vw.description, vw."startDate", vw."endDate",
                  vw."isActive", vw."createdAt",
                  u.name AS user_name, u.email AS user_email, u.phone AS user_phone
           FROM volunteer_works vw
           LEFT JOIN users u ON u.id = vw."userId"
           ORDER BY vw."createdAt" DESC
           LIMIT 200`
        );
        return res.status(200).json({
          volunteers: (rows || []).map((v) => ({
            id: v.id,
            userId: v.userId,
            role: v.role,
            description: v.description,
            startDate: v.startDate,
            endDate: v.endDate,
            isActive: v.isActive,
            createdAt: v.createdAt,
            user: { name: v.user_name, email: v.user_email, phone: v.user_phone },
          })),
          total: rows?.length || 0,
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao listar voluntários', detail: error?.message });
      }
    }

    if (path === '/api/admin/volunteers/status' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers['x-admin-token'] || req.headers?.authorization?.replace('Bearer ', '');
        if (!token) return res.status(401).json({ error: 'Unauthorized' });
        let ok = isDemoAdminToken(token);
        if (!ok) {
          try { const d: any = jwt.verify(token, JWT_SECRET); ok = d.role === 'ADMIN'; } catch {}
        }
        if (!ok) return res.status(401).json({ error: 'Invalid token' });

        const volunteerId = body?.volunteerId || body?.id;
        const isActive = body?.isActive !== false && body?.isActive !== 'false';
        if (!volunteerId) return res.status(400).json({ error: 'volunteerId é obrigatório' });

        await db.$executeRawUnsafe(
          `UPDATE volunteer_works
           SET "isActive" = $1,
               "endDate" = CASE WHEN $1 = false THEN NOW() ELSE "endDate" END,
               "updatedAt" = NOW()
           WHERE id = $2`,
          !!isActive,
          volunteerId
        );
        return res.status(200).json({
          message: isActive ? 'Voluntário ativado' : 'Voluntário desativado',
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao atualizar voluntário', detail: error?.message });
      }
    }

    // GET user notifications
    if (path === '/api/user/notifications' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }

        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) throw new Error('no user');
        } catch {
          return res.status(401).json({ error: 'Token inválido' });
        }

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT id, "userId", title, message, type, data, "isRead", "sentAt", "readAt"
           FROM notifications
           WHERE "userId" = $1 AND ${audienceFilter(req.query?.app)}
           ORDER BY "sentAt" DESC
           LIMIT 100`,
          userId
        );

        const notifications = (rows || []).map((n) => ({
          id: n.id,
          title: n.title,
          body: n.message,
          message: n.message,
          type: n.type,
          data: n.data || {},
          isRead: !!n.isRead,
          sentAt: n.sentAt,
          readAt: n.readAt,
        }));

        const unreadCount = notifications.filter((n) => !n.isRead).length;

        return res.status(200).json({
          notifications,
          unreadCount,
          total: notifications.length,
        });
      } catch (error: any) {
        console.error('❌ Erro ao buscar notificações:', error);
        return res.status(500).json({
          error: 'Erro ao carregar notificações',
          detail: error?.message || String(error),
        });
      }
    }

    // POST mark notification(s) as read
    if (path === '/api/user/notifications/read' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }

        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) throw new Error('no user');
        } catch {
          return res.status(401).json({ error: 'Token inválido' });
        }

        const { notificationId, markAll } = body || {};

        if (markAll) {
          await db.$executeRawUnsafe(
            `UPDATE notifications
             SET "isRead" = true, "readAt" = NOW()
             WHERE "userId" = $1 AND "isRead" = false AND ${audienceFilter(body?.app || req.query?.app)}`,
            userId
          );
          return res.status(200).json({ message: 'Todas as notificações foram marcadas como lidas' });
        }

        if (!notificationId) {
          return res.status(400).json({ error: 'notificationId é obrigatório' });
        }

        await db.$executeRawUnsafe(
          `UPDATE notifications
           SET "isRead" = true, "readAt" = NOW()
           WHERE id = $1 AND "userId" = $2`,
          notificationId,
          userId
        );

        return res.status(200).json({ message: 'Notificação marcada como lida' });
      } catch (error: any) {
        console.error('❌ Erro ao marcar notificação:', error);
        return res.status(500).json({ error: 'Erro ao atualizar notificação' });
      }
    }

    // GET user volunteer status/stats
    if (path === '/api/user/volunteer' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }

        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) throw new Error('no user');
        } catch {
          return res.status(401).json({ error: 'Token inválido' });
        }

        const works: any[] = await db.$queryRawUnsafe(
          `SELECT id, role, description, "startDate", "endDate", "isActive", "createdAt"
           FROM volunteer_works
           WHERE "userId" = $1
           ORDER BY "createdAt" DESC`,
          userId
        );

        const activeWork = (works || []).find((w) => w.isActive) || null;

        const eventRegs: any[] = await db.$queryRawUnsafe(
          `SELECT er.id, er.status, er."createdAt",
                  e.id AS event_id, e.title, e."startDate", e."endDate", e.location
           FROM event_registrations er
           INNER JOIN events e ON e.id = er."eventId"
           WHERE er."userId" = $1
           ORDER BY e."startDate" DESC
           LIMIT 20`,
          userId
        );

        const eventsAttended = (eventRegs || []).filter(
          (e) => e.status === 'CONFIRMED' || e.status === 'REGISTERED'
        ).length;
        // Estimativa simples: 3h por evento + 2h/semana se voluntário ativo
        let totalHours = eventsAttended * 3;
        if (activeWork?.startDate) {
          const start = new Date(activeWork.startDate).getTime();
          const weeks = Math.max(1, Math.floor((Date.now() - start) / (7 * 24 * 60 * 60 * 1000)));
          totalHours += weeks * 2;
        }
        const points = totalHours * 10;

        const rankingRows: any[] = await db.$queryRawUnsafe(
          `SELECT vw."userId", u.name,
                  COUNT(er.id)::int AS events_count
           FROM volunteer_works vw
           INNER JOIN users u ON u.id = vw."userId"
           LEFT JOIN event_registrations er ON er."userId" = vw."userId"
           WHERE vw."isActive" = true
           GROUP BY vw."userId", u.name
           ORDER BY events_count DESC, u.name ASC
           LIMIT 50`
        );

        let rank = 0;
        const ranking = (rankingRows || []).map((row, index) => {
          const entry = {
            position: index + 1,
            userId: row.userId,
            name: row.name,
            eventsCount: row.events_count || 0,
            points: (row.events_count || 0) * 30,
          };
          if (row.userId === userId) rank = entry.position;
          return entry;
        });

        if (!rank && activeWork) {
          rank = ranking.length + 1;
        }

        let level = 'Bronze';
        let nextLevelPoints = 100;
        let progress = Math.min(100, (points / 100) * 100);
        if (points >= 300) {
          level = 'Ouro';
          nextLevelPoints = 0;
          progress = 100;
        } else if (points >= 100) {
          level = 'Prata';
          nextLevelPoints = 300 - points;
          progress = ((points - 100) / 200) * 100;
        } else {
          nextLevelPoints = 100 - points;
          progress = (points / 100) * 100;
        }

        const now = Date.now();
        const events = (eventRegs || []).map((e) => {
          const start = new Date(e.startDate).getTime();
          return {
            id: e.event_id,
            title: e.title,
            date: e.startDate,
            location: e.location,
            hours: 3,
            status: start >= now ? 'upcoming' : 'completed',
            registrationStatus: e.status,
          };
        });

        return res.status(200).json({
          isVolunteer: !!activeWork,
          volunteerWork: activeWork,
          stats: {
            totalHours,
            eventsAttended,
            rank,
            points,
            level,
            nextLevelPoints,
            progress,
          },
          events,
          ranking: ranking.slice(0, 10),
        });
      } catch (error: any) {
        console.error('❌ Erro volunteer status:', error);
        return res.status(500).json({
          error: 'Erro ao carregar voluntariado',
          detail: error?.message || String(error),
        });
      }
    }

    // POST register as volunteer
    if (path === '/api/volunteers/register' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }

        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) throw new Error('no user');
        } catch {
          return res.status(401).json({ error: 'Token inválido' });
        }

        const role = (body?.role || '').toString().trim();
        const description = (body?.description || '').toString().trim();
        if (!role || role.length < 2) {
          return res.status(400).json({ error: 'Informe a área de atuação' });
        }

        const existing: any[] = await db.$queryRawUnsafe(
          `SELECT id FROM volunteer_works WHERE "userId" = $1 AND "isActive" = true LIMIT 1`,
          userId
        );
        if (existing?.[0]) {
          return res.status(400).json({ error: 'Você já está cadastrado como voluntário' });
        }

        const id = require('crypto').randomUUID();
        const startDate = body?.startDate ? new Date(body.startDate) : new Date();

        await db.$executeRawUnsafe(
          `INSERT INTO volunteer_works
            (id, "userId", role, description, "startDate", "endDate", "isActive", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, NULL, true, NOW(), NOW())`,
          id,
          userId,
          role,
          description || null,
          startDate
        );

        // Notificação de boas-vindas ao voluntariado
        try {
          const notifId = require('crypto').randomUUID();
          await db.$executeRawUnsafe(
            `INSERT INTO notifications
              (id, "userId", title, message, type, data, "isRead", "sentAt")
             VALUES ($1, $2, $3, $4, 'VOLUNTEER_OPPORTUNITY', $5::jsonb, false, NOW())`,
            notifId,
            userId,
            'Bem-vindo ao voluntariado!',
            `Você se cadastrou como voluntário na área: ${role}. Confira os próximos eventos.`,
            JSON.stringify({ screen: 'EventsCalendar' })
          );
        } catch (notifErr) {
          console.warn('Não foi possível criar notificação de voluntário:', notifErr);
        }

        return res.status(201).json({
          message: 'Cadastro de voluntário realizado com sucesso',
          volunteerWork: {
            id,
            userId,
            role,
            description: description || null,
            startDate,
            isActive: true,
          },
        });
      } catch (error: any) {
        console.error('❌ Erro register volunteer:', error);
        return res.status(500).json({
          error: 'Erro ao cadastrar voluntário',
          detail: error?.message || String(error),
        });
      }
    }

    // GET user volunteer status/stats - placeholder removed
    // GET transparency summary already above

    // GET user membership (cria automaticamente se não existir)
    if (path === '/api/user/membership' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        let userId: string;
        try {
          userId = decodeAuthUser(req).userId;
        } catch (authErr: any) {
          return res.status(401).json({ error: authErr?.message || 'Token inválido' });
        }

        try {
          await ensureMembershipBillingSchema(db);
        } catch (schemaErr) {
          console.warn('⚠️ Schema de membership não pôde ser atualizado agora:', schemaErr);
        }

        let user: any = null;
        try {
          const users: Array<{ id: string; name: string; email: string; cpf?: string; phone?: string }> =
            await db.$queryRawUnsafe(
              `SELECT id, name, email, cpf, phone FROM users WHERE id = $1 LIMIT 1`,
              userId
            );
          user = users?.[0];
        } catch {
          const users: any[] = await db.$queryRawUnsafe(
            `SELECT id, name, email, phone FROM users WHERE id = $1 LIMIT 1`,
            userId
          );
          user = users?.[0] ? { ...users[0], cpf: null } : null;
        }
        if (!user) {
          return res.status(404).json({ error: 'Usuário não encontrado' });
        }

        const membershipSelectFull = `SELECT id, "userId", "memberId", status, "startDate", "endDate",
                  "monthlyFee", "nextPayment", "paymentMethod", "qrCode",
                  "planCode", "planMonths", "lastPaymentId",
                  "createdAt", "updatedAt"
           FROM memberships WHERE "userId" = $1 LIMIT 1`;
        const membershipSelectBasic = `SELECT id, "userId", "memberId", status, "startDate", "endDate",
                  "monthlyFee", "nextPayment", "paymentMethod", "qrCode",
                  "createdAt", "updatedAt"
           FROM memberships WHERE "userId" = $1 LIMIT 1`;

        let rows: any[] = [];
        try {
          rows = await db.$queryRawUnsafe(membershipSelectFull, userId);
        } catch {
          rows = await db.$queryRawUnsafe(membershipSelectBasic, userId);
        }

        if (!rows?.[0]) {
          const membershipId = require('crypto').randomUUID();
          const memberId = `MEM${Date.now().toString().slice(-8)}`;
          const qrCode = `LIGADOBEM|${memberId}|${userId}`;
          const startDate = new Date();

          try {
            await db.$executeRawUnsafe(
              `INSERT INTO memberships
                (id, "userId", "memberId", status, "startDate", "endDate",
                 "monthlyFee", "nextPayment", "paymentMethod", "qrCode",
                 "planCode", "planMonths", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, 'PENDING_PAYMENT', $4, NULL, 24.90, $4, NULL, $5, NULL, NULL, NOW(), NOW())`,
              membershipId,
              userId,
              memberId,
              startDate,
              qrCode
            );
          } catch {
            await db.$executeRawUnsafe(
              `INSERT INTO memberships
                (id, "userId", "memberId", status, "startDate", "endDate",
                 "monthlyFee", "nextPayment", "paymentMethod", "qrCode",
                 "createdAt", "updatedAt")
               VALUES ($1, $2, $3, 'PENDING_PAYMENT', $4, NULL, 24.90, $4, NULL, $5, NOW(), NOW())`,
              membershipId,
              userId,
              memberId,
              startDate,
              qrCode
            );
          }

          try {
            rows = await db.$queryRawUnsafe(membershipSelectFull, userId);
          } catch {
            rows = await db.$queryRawUnsafe(membershipSelectBasic, userId);
          }
        } else if (!rows[0].qrCode) {
          const qrCode = `LIGADOBEM|${rows[0].memberId}|${userId}`;
          await db.$executeRawUnsafe(
            `UPDATE memberships SET "qrCode" = $1, "updatedAt" = NOW() WHERE id = $2`,
            qrCode,
            rows[0].id
          );
          rows[0].qrCode = qrCode;
        }

        let membership = rows[0];
        membership = await requirePaidMembership(db, membership, userId);

        const end = membership.endDate ? new Date(membership.endDate) : null;
        let status = membership.status;
        if ((!end || end.getTime() < Date.now()) && status === 'ACTIVE') {
          status = 'PENDING_PAYMENT';
          await db.$executeRawUnsafe(
            `UPDATE memberships SET status = 'PENDING_PAYMENT', "updatedAt" = NOW() WHERE id = $1`,
            membership.id
          );
        }

        return res.status(200).json({
          membership: {
            id: membership.id,
            userId: membership.userId,
            memberId: membership.memberId,
            status,
            startDate: membership.startDate,
            endDate: membership.endDate,
            monthlyFee: parseFloat(membership.monthlyFee?.toString?.() || '19.9'),
            nextPayment: membership.nextPayment,
            paymentMethod: membership.paymentMethod,
            qrCode: membership.qrCode,
            planCode: membership.planCode || null,
            planMonths: membership.planMonths || null,
            lastPaymentId: membership.lastPaymentId || null,
            isActiveMember: isMembershipCurrentlyActive({ status, endDate: end }),
            createdAt: membership.createdAt,
            updatedAt: membership.updatedAt,
          },
          paymentsEnabled: paymentsReady(),
          payments: paymentsInfo(),
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            cpf: user.cpf || null,
            phone: user.phone || null,
          },
        });
      } catch (error: any) {
        console.error('❌ Erro ao buscar membership:', error);
        return res.status(500).json({
          error: 'Erro ao carregar cartão de membro',
          detail: error?.message || String(error),
        });
      }
    }

    // GET planos de assinatura
    if (path === '/api/membership/plans' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        await ensureMembershipBillingSchema(db);
        const plans = await listMembershipPlans(db);
        const cardBin = String(req.query?.bin || req.query?.cardBin || '').replace(/\D/g, '').slice(0, 6);
        const info = paymentsInfo();
        const ready = info.ready;
        // Chave por plano: no Asaas o número de parcelas depende dos meses do plano
        const optionsByPlan = new Map<string, any[]>();
        await Promise.all(
          plans.map(async (p) => {
            if (!ready) {
              optionsByPlan.set(p.code, cashOnlyInstallmentOptions(p.amountCents));
              return;
            }
            try {
              optionsByPlan.set(
                p.code,
                await gatewayInstallmentPlans({ valueCents: p.amountCents, cardBin: cardBin || undefined, maxInstallments: p.months || 1 }),
              );
            } catch (feeErr: any) {
              console.warn('⚠️ Parcelamento do gateway falhou:', feeErr?.message || feeErr);
              optionsByPlan.set(p.code, [cashInstallmentOption(p.amountCents)]);
            }
          }),
        );
        return res.status(200).json({
          plans: plans.map((p) => ({
            ...p,
            installmentOptions: optionsByPlan.get(p.code) || cashOnlyInstallmentOptions(p.amountCents),
          })),
          paymentsEnabled: ready,
          payments: info,
          installmentSource: ready ? info.gateway.toLowerCase() : 'unavailable',
          installmentCount: Math.max(0, ...plans.map((p) => (optionsByPlan.get(p.code) || []).length)),
          installmentNote: info.hostedCard
            ? 'Parcelamento sem juros no cartão de crédito, até o número de meses do plano. O cartão é digitado na página segura do Asaas. PIX e boleto são à vista.'
            : 'O parcelamento no crédito usa as taxas oficiais do PagBank. PIX, boleto e débito são à vista, no valor do plano.',
        });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao listar planos', detail: error?.message });
      }
    }

    // GET parcelas oficiais PagBank (atualiza quando o BIN do cartão é informado)
    if (path === '/api/membership/installments' && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        await ensureMembershipBillingSchema(db);
        const planCode = String(req.query?.planCode || req.query?.plan || 'MONTHLY').toUpperCase();
        const plan = await getPlanByCode(db, planCode);
        if (!plan) return res.status(400).json({ error: 'Plano inválido' });
        const cardBin = String(req.query?.bin || req.query?.cardBin || '').replace(/\D/g, '').slice(0, 6);
        if (!paymentsReady()) {
          return res.status(200).json({
            planCode: plan.code,
            amountCents: plan.amountCents,
            options: cashOnlyInstallmentOptions(plan.amountCents),
            source: 'unavailable',
          });
        }
        const options = await gatewayInstallmentPlans({
          valueCents: plan.amountCents,
          cardBin: cardBin || undefined,
          maxInstallments: plan.months || 1,
        });
        const gw = activeGateway();
        return res.status(200).json({
          planCode: plan.code,
          amountCents: plan.amountCents,
          options,
          source: gw.toLowerCase(),
          installmentNote: gw === 'ASAAS'
            ? 'Parcelamento sem juros, até o número de meses do plano.'
            : 'Valores consultados na API de taxas do PagBank para o cartão informado.',
        });
      } catch (error: any) {
        console.warn('⚠️ Erro ao consultar parcelas:', error?.message || error);
        return res.status(502).json({
          error: 'Não foi possível consultar o parcelamento',
          detail: error?.message || String(error),
        });
      }
    }

    // POST checkout assinatura (PIX / BOLETO / CARTÃO)
    // Chave pública do PagBank para o app criptografar o cartão no aparelho.
    if (path === '/api/membership/card-public-key' && method === 'GET') {
      try {
        decodeAuthUser(req);
      } catch (authErr: any) {
        return res.status(401).json({ error: authErr?.message || 'Token inválido' });
      }
      if (!paymentsReady()) {
        return res.status(503).json({ error: 'Pagamentos ainda não configurados.' });
      }
      try {
        const publicKey = await gatewayCardPublicKey();
        return res.status(200).json({ publicKey, ...paymentsInfo() });
      } catch (e: any) {
        console.error('❌ PagBank public key:', e?.payload || e?.message);
        return res.status(502).json({ error: 'Não foi possível obter a chave de criptografia do cartão.' });
      }
    }

    if (path === '/api/membership/checkout' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        await ensureMembershipBillingSchema(db);
        let userId: string;
        try {
          userId = decodeAuthUser(req).userId;
        } catch (authErr: any) {
          return res.status(401).json({ error: authErr?.message || 'Token inválido' });
        }

        if (!paymentsReady()) {
          return res.status(503).json({
            error: 'Pagamentos ainda não configurados. Conecte a conta Asaas da ONG.',
          });
        }
        const hostedCard = paymentsInfo().hostedCard;

        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const planCode = String(body.planCode || body.plan || 'MONTHLY').toUpperCase();
        const method = String(body.method || 'PIX').toUpperCase();
        if (!['PIX', 'BOLETO', 'CREDIT_CARD', 'DEBIT_CARD'].includes(method)) {
          return res.status(400).json({ error: 'Método inválido. Use PIX, BOLETO, CREDIT_CARD ou DEBIT_CARD' });
        }

        const plan = await getPlanByCode(db, planCode);
        if (!plan) return res.status(400).json({ error: 'Plano inválido' });

        const requestedInstallments =
          method === 'CREDIT_CARD'
            ? Math.max(1, Math.min(12, Number(body.installments || 1)))
            : 1;
        const cardNumber = String(body.card?.number || '').replace(/\D/g, '');
        // O app novo manda só o cartão criptografado + BIN (6 primeiros dígitos, não sensível).
        const cardBin = (String(body.card?.bin || '').replace(/\D/g, '') || cardNumber).slice(0, 6);
        const isCardMethod = method === 'CREDIT_CARD' || method === 'DEBIT_CARD';
        if (isCardMethod && !hostedCard && !body.card?.encrypted) {
          if (process.env.ALLOW_RAW_CARD === 'false') {
            return res.status(400).json({
              error: 'Atualize o aplicativo para pagar com cartão com segurança.',
              code: 'CARD_ENCRYPTION_REQUIRED',
            });
          }
          console.warn('⚠️ Checkout com cartão em claro (app desatualizado). Defina ALLOW_RAW_CARD=false após a atualização.');
        }
        let installmentQuote: any = {
          installments: 1,
          installmentCents: plan.amountCents,
          totalCents: plan.amountCents,
          interestCents: 0,
          interestFree: true,
          buyerInterestTotalCents: 0,
          buyerInterestInstallments: 0,
        };
        if (method === 'CREDIT_CARD') {
          try {
            const pagbankOptions = await gatewayInstallmentPlans({
              valueCents: plan.amountCents,
              cardBin: cardBin || undefined,
              maxInstallments: plan.months || 1,
            });
            installmentQuote =
              pagbankOptions.find((o) => o.installments === requestedInstallments) ||
              pagbankOptions[0] ||
              cashInstallmentOption(plan.amountCents);
          } catch (feeErr: any) {
            console.error('❌ Parcelamento no checkout:', feeErr?.message || feeErr);
            if (requestedInstallments > 1) {
              return res.status(502).json({
                error: 'Não foi possível obter as opções de parcelamento. Tente à vista ou novamente em instantes.',
              });
            }
            installmentQuote = cashInstallmentOption(plan.amountCents);
          }
        }
        const chargeAmountCents = installmentQuote.totalCents;
        const chargeAmount = chargeAmountCents / 100;

        const users: any[] = await db.$queryRawUnsafe(
          `SELECT id, name, email, cpf, phone FROM users WHERE id = $1 LIMIT 1`,
          userId
        );
        const user = users?.[0];
        if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });

        const taxId = String(body.cpf || user.cpf || '').replace(/\D/g, '');
        if (taxId.length !== 11 && taxId.length !== 14) {
          return res.status(400).json({
            error: 'CPF necessário para gerar o pagamento. Atualize seu perfil ou informe o CPF.',
            code: 'CPF_REQUIRED',
          });
        }

        let boletoAddress: any = null;
        if (method === 'BOLETO') {
          const norm = normalizeBoletoAddress(body.address);
          if (norm.error) {
            return res.status(400).json({ error: norm.error, code: 'ADDRESS_REQUIRED' });
          }
          boletoAddress = norm.address;
        }

        // Garante membership
        let memberships: any[] = await db.$queryRawUnsafe(
          `SELECT id, "memberId", "endDate", "qrCode" FROM memberships WHERE "userId" = $1 LIMIT 1`,
          userId
        );
        if (!memberships?.[0]) {
          const membershipId = require('crypto').randomUUID();
          const memberId = `MEM${Date.now().toString().slice(-8)}`;
          const qrCode = `LIGADOBEM|${memberId}|${userId}`;
          await db.$executeRawUnsafe(
            `INSERT INTO memberships
              (id, "userId", "memberId", status, "startDate", "endDate",
               "monthlyFee", "nextPayment", "qrCode", "createdAt", "updatedAt")
             VALUES ($1,$2,$3,'PENDING_PAYMENT',NOW(),NULL,$4,NOW(),$5,NOW(),NOW())`,
            membershipId,
            userId,
            memberId,
            plan.amount,
            qrCode
          );
          memberships = await db.$queryRawUnsafe(
            `SELECT id, "memberId", "endDate", "qrCode" FROM memberships WHERE "userId" = $1 LIMIT 1`,
            userId
          );
        }

        const membership = memberships[0];
        const paymentId = require('crypto').randomUUID();
        const referenceId = `MEM-${paymentId.slice(0, 8)}-${plan.code}`;
        const apiBase =
          process.env.API_PUBLIC_URL ||
          process.env.BACKEND_URL ||
          'https://nova-versao-liga-do-bem.vercel.app';
        const notificationUrl = gatewayNotificationUrl(apiBase);

        let order;
        try {
          order = await createGatewayOrder({
            referenceId,
            amountCents: chargeAmountCents,
            itemAmountCents: plan.amountCents,
            description: `Assinatura ${plan.name} — ${(await currentOrgNames(db)).name}`,
            customer: {
              name: user.name,
              email: user.email,
              taxId,
              phone: body.phone || user.phone,
            },
            method: method as any,
            notificationUrl,
            card: body.card && !hostedCard
              ? {
                  encrypted: body.card.encrypted || undefined,
                  number: body.card.number,
                  expMonth: body.card.expMonth || body.card.exp_month,
                  expYear: body.card.expYear || body.card.exp_year,
                  securityCode: body.card.securityCode || body.card.security_code || body.card.cvv,
                  holderName: body.card.holderName || body.card.holder_name || user.name,
                }
              : undefined,
            installments: installmentQuote.installments,
            address: boletoAddress,
            buyerInterest:
              method === 'CREDIT_CARD' && installmentQuote.buyerInterestTotalCents > 0
                ? {
                    total: installmentQuote.buyerInterestTotalCents,
                    installments: installmentQuote.buyerInterestInstallments || 1,
                  }
                : null,
          });
        } catch (e: any) {
          console.error('❌ Checkout (gateway):', e?.payload || e?.message);
          return res.status(e?.status === 400 && e?.code ? 400 : 502).json({
            error: e?.message || 'Falha ao criar o pagamento',
            code: e?.code || null,
            detail: e?.code ? null : e?.payload || null,
          });
        }

        const expiresAt = order.pixExpiration ? new Date(order.pixExpiration) : new Date(Date.now() + 60 * 60 * 1000);
        const immediatePaid = isPaidStatus(order.chargeStatus);

        await db.$executeRawUnsafe(
          `INSERT INTO payments
            (id, amount, description, type, status, gateway, "gatewayId", "paymentUrl", "qrCode",
             "expiresAt", "paidAt", "gatewayData", "userEmail", "userName", "userPhone", "userId",
             "membershipId", method, "pixCopyPaste", "boletoUrl", "boletoBarcode",
             "planCode", "planMonths", "createdAt", "updatedAt")
           VALUES
            ($1, $2, $3, 'MEMBERSHIP', $4::"PaymentStatus", $22, $5, $6, $7,
             $8, $9, $10::jsonb, $11, $12, $13, $14,
             $15, $16, $17, $18, $19,
             $20, $21, NOW(), NOW())`,
          paymentId,
          chargeAmount,
          `Assinatura ${plan.name}`,
          immediatePaid ? 'APPROVED' : 'PENDING',
          order.id,
          order.paymentLink || order.boletoUrl || null,
          order.pixQrImage || null,
          expiresAt,
          immediatePaid ? new Date() : null,
          JSON.stringify({
            ...(order.raw || {}),
            installmentQuote,
            planAmountCents: plan.amountCents,
            splitFeeCents: order.splitFeeCents || 0,
          }),
          user.email,
          user.name,
          user.phone || null,
          userId,
          membership.id,
          method,
          order.pixCopyPaste || null,
          order.boletoUrl || null,
          order.boletoFormattedBarcode || order.boletoBarcode || null,
          plan.code,
          plan.months,
          order.gateway
        );

        if (immediatePaid) {
          await activateMembershipFromPayment(db, paymentId);
        } else {
          // Só marca como pendente quem NÃO está no período pago. Um membro ativo que gera
          // PIX/boleto de renovação continua ativo até o fim do período (ou até pagar).
          await db.$executeRawUnsafe(
            `UPDATE memberships
             SET status = 'PENDING_PAYMENT',
                 "monthlyFee" = $1,
                 "planCode" = $2,
                 "planMonths" = $3,
                 "updatedAt" = NOW()
             WHERE id = $4
               AND NOT (status = 'ACTIVE' AND "endDate" IS NOT NULL AND "endDate" >= NOW())`,
            plan.amount,
            plan.code,
            plan.months,
            membership.id
          );
        }

        return res.status(200).json({
          payment: {
            id: paymentId,
            status: immediatePaid ? 'APPROVED' : 'PENDING',
            method,
            amount: chargeAmount,
            amountCents: chargeAmountCents,
            planAmount: plan.amount,
            planAmountCents: plan.amountCents,
            installments: installmentQuote.installments,
            installmentQuote,
            planCode: plan.code,
            planName: plan.name,
            planMonths: plan.months,
            gatewayId: order.id,
            pixCopyPaste: order.pixCopyPaste || null,
            pixQrImage: order.pixQrImage || null,
            pixExpiration: order.pixExpiration || null,
            boletoUrl: order.boletoUrl || null,
            boletoBarcode: order.boletoFormattedBarcode || order.boletoBarcode || null,
            paymentUrl: order.paymentLink || null,
            chargeStatus: order.chargeStatus || null,
            gateway: order.gateway,
          },
          message: immediatePaid
            ? 'Pagamento aprovado! Sua assinatura está ativa.'
            : isCardMethod && order.paymentLink
              ? HOSTED_CARD_MESSAGE
            : method === 'PIX'
              ? 'PIX gerado. Pague e aguarde a confirmação automática.'
              : method === 'BOLETO'
                ? 'Boleto gerado. A ativação ocorre após a compensação.'
                : 'Pagamento em processamento.',
        });
      } catch (error: any) {
        console.error('❌ Erro no checkout de membership:', error);
        return res.status(500).json({
          error: 'Erro ao iniciar pagamento',
          detail: error?.message || String(error),
        });
      }
    }

    // GET status do pagamento da assinatura
    if (path.startsWith('/api/membership/payments/') && method === 'GET') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) return res.status(401).json({ error: 'Token de autenticação necessário' });
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
          if (!userId) throw new Error('no user');
        } catch {
          return res.status(401).json({ error: 'Token inválido' });
        }

        const paymentId = path.split('/api/membership/payments/')[1]?.split('/')[0];
        if (!paymentId) return res.status(400).json({ error: 'paymentId obrigatório' });

        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT id, "userId", status, method, amount, "planCode", "planMonths",
                  "pixCopyPaste", "qrCode", "boletoUrl", "boletoBarcode", "paymentUrl",
                  "gatewayId", "paidAt", "expiresAt", "createdAt"
           FROM payments WHERE id = $1 LIMIT 1`,
          paymentId
        );
        const payment = rows?.[0];
        if (!payment || payment.userId !== userId) {
          return res.status(404).json({ error: 'Pagamento não encontrado' });
        }

        if (payment.status === 'PENDING' && payment.gatewayId) {
          try {
            await syncPaymentFromGateway(db, payment.id);
            const refreshed: any[] = await db.$queryRawUnsafe(
              `SELECT id, status, "paidAt" FROM payments WHERE id = $1 LIMIT 1`,
              payment.id
            );
            if (refreshed?.[0]) {
              payment.status = refreshed[0].status;
              payment.paidAt = refreshed[0].paidAt;
            }
          } catch (e) {
            console.warn('⚠️ Sync PagBank falhou:', (e as any)?.message);
          }
        }

        return res.status(200).json({ payment });
      } catch (error: any) {
        return res.status(500).json({ error: 'Erro ao consultar pagamento', detail: error?.message });
      }
    }

    // Webhook PagBank
    if (path === '/api/webhooks/pagbank' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        // Autenticidade: x-authenticity-token = sha256("{PAGBANK_TOKEN}-{corpo cru}").
        // Modo padrão "monitor" (só registra); PAGBANK_WEBHOOK_SIGNATURE=enforce passa a recusar.
        // Mesmo sem bloquear, nada é liberado com base no corpo: o pedido é sempre consultado no PagBank.
        // Homologação: notificação do SANDBOX com referência LIGA-HOMOLOG só é guardada para o relatório
        const raw0 = await readRawBody(req);
        {
          let parsed: any = null;
          try { parsed = raw0 ? JSON.parse(raw0) : (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body); } catch { parsed = null; }
          const sbToken = String(process.env.PAGBANK_SANDBOX_TOKEN || '').trim();
          const sbValid = sbToken && raw0 !== null ? verifyPagBankWebhook(sbToken, raw0, (req.headers['x-authenticity-token'] || '').toString()) : null;
          if (await captureHomologWebhook(db, parsed, req.headers, sbValid)) {
            return res.status(200).json({ received: true });
          }
        }
        const sigMode = webhookSignatureMode();
        if (sigMode !== 'off') {
          const raw = raw0;
          const received = (req.headers['x-authenticity-token'] || '').toString();
          const valid = raw !== null && verifyPagBankWebhook(getPagBankConfig().token, raw, received);
          console.log(`🔏 Webhook PagBank: assinatura ${valid ? 'válida' : received ? 'INVÁLIDA' : 'ausente'} (modo ${sigMode}, corpo cru ${raw === null ? 'indisponível' : raw.length + ' bytes'})`);
          if (!valid && sigMode === 'enforce') {
            return res.status(401).json({ error: 'Assinatura do webhook inválida' });
          }
        }
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const orderId =
          body?.id ||
          body?.order?.id ||
          body?.resource?.id ||
          body?.charges?.[0]?.id ||
          null;

        // PagBank às vezes manda só o id; buscamos payments pelo gatewayId (order)
        let paymentRows: any[] = [];
        if (orderId) {
          // Com separação ligada, o aviso só mexe em pagamentos da ONG da URL (?org=)
          paymentRows = await db.$queryRawUnsafe(
            `SELECT id, "gatewayId", status FROM payments
             WHERE ("gatewayId" = $1 OR "gatewayData"::text ILIKE $2)${isolationOn() ? ' AND "orgId" = $3' : ''}
             ORDER BY "createdAt" DESC LIMIT 5`,
            orderId,
            `%${orderId}%`,
            ...(isolationOn() ? [currentOrgId()] : [])
          );
        }

        // Se veio charge id, tenta achar order relacionado
        if (!paymentRows?.[0] && body?.charges?.[0]?.id) {
          paymentRows = await db.$queryRawUnsafe(
            `SELECT id, "gatewayId", status FROM payments
             WHERE "gatewayData"::text ILIKE $1${isolationOn() ? ' AND "orgId" = $2' : ''}
             ORDER BY "createdAt" DESC LIMIT 5`,
            `%${body.charges[0].id}%`,
            ...(isolationOn() ? [currentOrgId()] : [])
          );
        }

        for (const p of paymentRows || []) {
          if (p.gatewayId) {
            try {
              // Consulta o pedido no PagBank (nunca confia no corpo do webhook) e aplica:
              // assinatura ou doação, de forma idempotente.
              await syncPaymentFromGateway(db, p.id);
            } catch (e) {
              console.warn('⚠️ Webhook sync falhou para', p.id, (e as any)?.message);
            }
          }
        }

        return res.status(200).json({ received: true });
      } catch (error: any) {
        console.error('❌ Webhook PagBank:', error);
        return res.status(200).json({ received: true, warning: error?.message });
      }
    }

    // Webhook Asaas. Autenticidade: header asaas-access-token = token cadastrado no webhook da conta
    // da ONG (guardado na conexão). Mesmo válido, nada é liberado pelo corpo: o pagamento é sempre
    // consultado no Asaas. Outras ONGs chegam com ?org= (a conta e o token certos).
    if (path === '/api/webhooks/asaas' && method === 'POST') {
      const db = getPrisma();
      if (!db) return res.status(503).json({ error: 'Database not configured' });
      try {
        const expected = getAsaasConfig().webhookToken;
        const received = String(req.headers['asaas-access-token'] || '');
        if (expected && !verifyAsaasWebhook(expected, received)) {
          console.warn('🔏 Webhook Asaas com token inválido', currentOrgId());
          return res.status(401).json({ error: 'Token do webhook inválido' });
        }
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const event = String(body?.event || '');
        const asaasId = String(body?.payment?.id || '');
        const installment = String(body?.payment?.installment || '');
        if (!event.startsWith('PAYMENT_') || !asaasId) return res.status(200).json({ received: true, ignored: true });
        const iso = isolationOn();
        const rows: any[] = await db.$queryRawUnsafe(
          `SELECT id FROM payments
            WHERE gateway = 'ASAAS' AND ("gatewayId" = $1 OR ($2 <> '' AND "gatewayData"->>'installment' = $2))${iso ? ' AND "orgId" = $3' : ''}
            ORDER BY "createdAt" DESC LIMIT 5`,
          asaasId,
          installment,
          ...(iso ? [currentOrgId()] : []),
        );
        for (const p of rows || []) {
          try {
            await syncPaymentFromGateway(db, p.id);
          } catch (e) {
            console.warn('⚠️ Webhook Asaas: sync falhou para', p.id, (e as any)?.message);
          }
        }
        return res.status(200).json({ received: true });
      } catch (error: any) {
        // 200 para o Asaas não pausar a fila; o polling do app e o próximo aviso corrigem
        console.error('❌ Webhook Asaas:', error);
        return res.status(200).json({ received: true, warning: error?.message });
      }
    }

    // POST renew membership — agora exige checkout (não libera grátis)
    if (path === '/api/user/membership/renew' && method === 'POST') {
      return res.status(400).json({
        error: 'A renovação agora é feita por pagamento (PIX, boleto ou cartão).',
        code: 'CHECKOUT_REQUIRED',
        checkoutPath: '/api/membership/checkout',
      });
    }

    // GET user donations
    if (path === '/api/user/donations' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        const donations = await db.donation.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            amount: true,
            method: true,
            status: true,
            description: true,
            createdAt: true,
          }
        });
        
        return res.status(200).json({ donations, total: donations.length });
      } catch (error: any) {
        console.error('❌ Erro ao buscar doações:', error);
        return res.status(500).json({ error: 'Erro interno do servidor' });
      }
    }

    // GET user adoptions
    if (path === '/api/user/adoptions' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        const adoptions = await db.adoption.findMany({
          where: { userId },
          include: {
            animal: {
              select: {
                id: true,
                name: true,
                species: true,
                breed: true,
                image: true,
              }
            }
          },
          orderBy: { applicationDate: 'desc' }
        });
        
        return res.status(200).json({ adoptions, total: adoptions.length });
      } catch (error: any) {
        console.error('❌ Erro ao buscar adoções:', error);
        return res.status(500).json({ error: 'Erro interno do servidor' });
      }
    }

    // GET user events
    if (path === '/api/user/events' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        const registrations = await db.eventRegistration.findMany({
          where: { userId },
          include: {
            event: {
              select: {
                id: true,
                title: true,
                description: true,
                type: true,
                startDate: true,
                endDate: true,
                location: true,
                address: true,
                image: true,
              }
            }
          },
          orderBy: { createdAt: 'desc' }
        });
        
        return res.status(200).json({ events: registrations, total: registrations.length });
      } catch (error: any) {
        console.error('❌ Erro ao buscar eventos:', error);
        return res.status(500).json({ error: 'Erro interno do servidor' });
      }
    }

    // POST user avatar upload
    if (path === '/api/user/avatar/upload' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        const { imageBase64 } = body;
        
        if (!imageBase64) {
          return res.status(400).json({ error: 'Imagem não fornecida' });
        }
        
        // Verificar se Cloudinary está configurado
        const cloudinaryInstance = getCloudinary();
        let avatarUrl: string;
        
        if (cloudinaryInstance) {
          // Upload para Cloudinary (método preferido)
          try {
            const uploadResult = await new Promise((resolve, reject) => {
              cloudinaryInstance.uploader.upload(
                imageBase64,
                {
                  folder: 'liga-do-bem/avatars',
                  public_id: `avatar_${userId}_${Date.now()}`,
                  overwrite: true,
                  resource_type: 'image',
                  transformation: [
                    { width: 400, height: 400, crop: 'fill', gravity: 'face' },
                    { quality: 'auto' },
                  ],
                },
                (error: any, result: any) => {
                  if (error) reject(error);
                  else resolve(result);
                }
              );
            });
            
            avatarUrl = (uploadResult as any).secure_url;
            console.log('✅ Avatar enviado para Cloudinary:', avatarUrl);
          } catch (uploadError: any) {
            console.error('❌ Erro ao fazer upload para Cloudinary:', uploadError);
            return res.status(500).json({ 
              error: 'Erro ao fazer upload da imagem',
              details: uploadError.message 
            });
          }
        } else {
          // Fallback: salvar como data URI base64 (temporário até configurar Cloudinary)
          console.warn('⚠️ Cloudinary não configurado, usando fallback base64');
          
          // Garantir que o base64 tenha o prefixo data:image
          let base64Data = imageBase64;
          if (!base64Data.startsWith('data:')) {
            // Tentar detectar o tipo da imagem pelo conteúdo
            // Por padrão, assumir JPEG se não conseguir detectar
            const imageType = 'image/jpeg';
            base64Data = `data:${imageType};base64,${base64Data}`;
          }
          
          // Verificar tamanho do base64 (limite de ~1MB para evitar problemas)
          // Calcular tamanho aproximado: base64 é ~33% maior que o binário original
          const base64Length = base64Data.length;
          // Estimar tamanho aproximado (base64 tem overhead de ~33%)
          const estimatedSize = (base64Length * 3) / 4;
          const maxSize = 1024 * 1024; // 1MB
          
          console.log(`📊 Tamanho estimado do base64: ${(estimatedSize / 1024).toFixed(2)} KB (${base64Length} caracteres)`);
          
          if (estimatedSize > maxSize) {
            console.error('❌ Imagem muito grande para salvar como base64:', estimatedSize, 'bytes estimados');
            return res.status(413).json({ 
              error: 'Imagem muito grande. Por favor, use uma imagem menor ou configure Cloudinary.',
              details: `Tamanho estimado da imagem: ${(estimatedSize / 1024).toFixed(2)} KB. Limite: ${(maxSize / 1024).toFixed(2)} KB. Configure Cloudinary nas variáveis de ambiente para suportar imagens maiores.`
            });
          }
          
          avatarUrl = base64Data;
          console.log('✅ Avatar salvo como data URI (fallback)');
        }
        
        // Verificar se o usuário existe antes de atualizar
        console.log('🔍 Verificando se usuário existe:', userId);
        const userExists = await db.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, name: true }
        });
        
        if (!userExists) {
          console.error('❌ Usuário não encontrado:', userId);
          return res.status(404).json({ 
            error: 'Usuário não encontrado',
            details: `Usuário com ID ${userId} não existe no banco de dados`
          });
        }
        
        console.log('✅ Usuário encontrado');
        
        // Atualizar avatar do usuário no banco
        try {
          // Limitar tamanho do avatarUrl para evitar problemas (PostgreSQL TEXT pode ser muito grande, mas vamos limitar para segurança)
          const maxAvatarLength = 10 * 1024 * 1024; // 10MB (muito generoso, mas seguro)
          if (avatarUrl.length > maxAvatarLength) {
            console.error('❌ Avatar URL muito grande:', avatarUrl.length, 'caracteres');
            return res.status(413).json({ 
              error: 'Imagem muito grande. Por favor, use uma imagem menor ou configure Cloudinary.',
              details: `Tamanho: ${(avatarUrl.length / 1024).toFixed(2)} KB. Limite: ${(maxAvatarLength / 1024).toFixed(2)} KB.`
            });
          }
          
          console.log('💾 Tentando atualizar avatar no banco...', {
            userId,
            avatarUrlLength: avatarUrl.length,
            avatarUrlPreview: avatarUrl.substring(0, 50) + '...'
          });
          
          const updatedUser = await db.user.update({
            where: { id: userId },
            data: { avatar: avatarUrl },
            select: {
              id: true,
              email: true,
              avatar: true
            }
          });
          
          console.log('✅ Avatar atualizado no banco de dados com sucesso:', {
            userId: updatedUser.id,
            email: updatedUser.email,
            avatarLength: updatedUser.avatar?.length || 0
          });
          
          return res.status(200).json({
            success: true,
            avatarUrl: avatarUrl,
            message: 'Avatar atualizado com sucesso',
          });
        } catch (dbError: any) {
          console.error('❌ Erro ao atualizar avatar no banco:', dbError);
          console.error('❌ Detalhes completos do erro:', {
            code: dbError.code,
            message: dbError.message,
            meta: dbError.meta,
            stack: dbError.stack?.substring(0, 500), // Primeiros 500 chars do stack
          });
          
          // Verificar tipos específicos de erro
          if (dbError.code === 'P2025') {
            return res.status(404).json({ 
              error: 'Usuário não encontrado',
              details: 'O usuário não existe no banco de dados'
            });
          }
          
          if (dbError.message?.includes('value too long') || 
              dbError.message?.includes('string too long') ||
              dbError.message?.includes('exceeds maximum')) {
            return res.status(413).json({ 
              error: 'Imagem muito grande. Por favor, use uma imagem menor ou configure Cloudinary.',
              details: 'O tamanho máximo permitido foi excedido. Configure Cloudinary nas variáveis de ambiente para suportar imagens maiores.'
            });
          }
          
          if (dbError.message?.includes('column') && dbError.message?.includes('does not exist')) {
            return res.status(500).json({ 
              error: 'Erro de configuração do banco de dados',
              details: 'O campo avatar não existe na tabela. Execute as migrações do Prisma.'
            });
          }
          
          return res.status(500).json({ 
            error: 'Erro ao salvar avatar no banco de dados',
            details: dbError.message || 'Erro desconhecido',
            code: dbError.code || 'UNKNOWN'
          });
        }
      } catch (error: any) {
        console.error('❌ Erro ao fazer upload de avatar:', error);
        console.error('❌ Stack trace:', error.stack);
        return res.status(500).json({ 
          error: 'Erro interno do servidor',
          details: error.message || 'Erro desconhecido'
        });
      }
    }

    // GET user stats
    if (path === '/api/user/stats' && method === 'GET') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      try {
        const token = req.headers?.authorization?.replace('Bearer ', '') || null;
        if (!token) {
          return res.status(401).json({ error: 'Token de autenticação necessário' });
        }
        
        let userId: string;
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET);
          userId = decoded.userId || decoded.id;
        } catch (e) {
          return res.status(401).json({ error: 'Token inválido' });
        }
        
        const [donationsCount, donationsTotal, adoptionsCount, volunteerWorks] = await Promise.all([
          db.donation.count({ where: { userId, status: 'APPROVED' } }),
          db.donation.aggregate({
            where: { userId, status: 'APPROVED' },
            _sum: { amount: true }
          }),
          db.adoption.count({ where: { userId, status: 'COMPLETED' } }),
          db.volunteerWork.findMany({
            where: { userId, isActive: true },
            select: { startDate: true, endDate: true }
          }).catch(() => [])
        ]);
        
        const totalDonations = donationsTotal._sum.amount ? parseFloat(donationsTotal._sum.amount.toString()) : 0;
        
        // Calcular horas de voluntariado (simulado - baseado em trabalhos ativos)
        // Se não houver campo hours, usar contagem de trabalhos ativos
        const volunteerHours = volunteerWorks.length; // Simplificado por enquanto
        
        return res.status(200).json({
          donations: donationsCount,
          donationsTotal: totalDonations,
          adoptions: adoptionsCount,
          volunteerHours: volunteerHours,
        });
      } catch (error: any) {
        console.error('❌ Erro ao buscar estatísticas:', error);
        return res.status(500).json({ error: 'Erro interno do servidor' });
      }
    }

    // POST /api/admin/migrate - Executar migrations (apenas para administradores)
    if (path === '/api/admin/migrate' && method === 'POST') {
      const db = getPrisma();
      if (!db) {
        return res.status(503).json({ error: 'Database not configured' });
      }
      
      try {
        // Autorização: garantida pela trava global de admin (JWT com role ADMIN).

        const migrationType = body.migrationType || 'cpf'; // 'cpf' ou 'new-features'
        
        if (migrationType === 'new-features') {
          console.log('🔄 Executando migration para novas funcionalidades (Help Info, Pets, Vaccinations, App Versions)...');
          
          try {
            // Ler e executar o arquivo de migration
            const fs = require('fs');
            const path = require('path');
            const migrationPath = path.join(process.cwd(), 'prisma', 'migrations', '20250120000000_add_new_features', 'migration.sql');
            
            let migrationSQL: string;
            try {
              migrationSQL = fs.readFileSync(migrationPath, 'utf8');
            } catch (fileError: any) {
              // Se não conseguir ler o arquivo, executar SQL inline
              console.log('⚠️ Não foi possível ler arquivo de migration, executando SQL inline...');
              migrationSQL = `
                -- Criar enum PetGender se não existir
                DO $$ BEGIN
                    CREATE TYPE "PetGender" AS ENUM ('MALE', 'FEMALE', 'UNKNOWN');
                EXCEPTION
                    WHEN duplicate_object THEN null;
                END $$;

                -- Nota: VaccinationStatus não é usado no schema atual

                -- Criar tabela help_info
                CREATE TABLE IF NOT EXISTS "help_info" (
                    "id" TEXT NOT NULL,
                    "category" TEXT NOT NULL,
                    "title" TEXT NOT NULL,
                    "description" TEXT,
                    "items" JSONB NOT NULL DEFAULT '[]',
                    "order" INTEGER NOT NULL DEFAULT 0,
                    "isActive" BOOLEAN NOT NULL DEFAULT true,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL,
                    CONSTRAINT "help_info_pkey" PRIMARY KEY ("id")
                );

                CREATE UNIQUE INDEX IF NOT EXISTS "help_info_category_key" ON "help_info"("category");

                -- Criar tabela pets
                CREATE TABLE IF NOT EXISTS "pets" (
                    "id" TEXT NOT NULL,
                    "userId" TEXT NOT NULL,
                    "name" TEXT NOT NULL,
                    "species" TEXT NOT NULL,
                    "breed" TEXT,
                    "birthDate" TIMESTAMP(3),
                    "photo" TEXT,
                    "gender" TEXT,
                    "color" TEXT,
                    "weight" DOUBLE PRECISION,
                    "microchip" TEXT,
                    "notes" TEXT,
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL,
                    CONSTRAINT "pets_pkey" PRIMARY KEY ("id")
                );

                DO $$ BEGIN
                    ALTER TABLE "pets" ADD CONSTRAINT "pets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
                EXCEPTION
                    WHEN duplicate_object THEN null;
                END $$;

                -- Criar tabela vaccinations
                CREATE TABLE IF NOT EXISTS "vaccinations" (
                    "id" TEXT NOT NULL,
                    "petId" TEXT NOT NULL,
                    "vaccineName" TEXT NOT NULL,
                    "vaccineType" TEXT,
                    "applicationDate" TIMESTAMP(3) NOT NULL,
                    "nextDoseDate" TIMESTAMP(3),
                    "batchNumber" TEXT,
                    "veterinarian" TEXT,
                    "veterinarianCRMV" TEXT,
                    "clinicName" TEXT,
                    "clinicId" TEXT,
                    "notes" TEXT,
                    "isVerified" BOOLEAN NOT NULL DEFAULT false,
                    "verifiedAt" TIMESTAMP(3),
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL,
                    CONSTRAINT "vaccinations_pkey" PRIMARY KEY ("id")
                );

                DO $$ BEGIN
                    ALTER TABLE "vaccinations" ADD CONSTRAINT "vaccinations_petId_fkey" FOREIGN KEY ("petId") REFERENCES "pets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
                EXCEPTION
                    WHEN duplicate_object THEN null;
                END $$;

                -- Criar tabela app_versions
                CREATE TABLE IF NOT EXISTS "app_versions" (
                    "id" TEXT NOT NULL,
                    "version" TEXT NOT NULL,
                    "versionCode" INTEGER NOT NULL,
                    "minVersion" TEXT,
                    "apkUrl" TEXT,
                    "apkSize" INTEGER,
                    "releaseNotes" TEXT,
                    "isMandatory" BOOLEAN NOT NULL DEFAULT false,
                    "isActive" BOOLEAN NOT NULL DEFAULT true,
                    "platform" TEXT NOT NULL DEFAULT 'android',
                    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    "updatedAt" TIMESTAMP(3) NOT NULL,
                    CONSTRAINT "app_versions_pkey" PRIMARY KEY ("id")
                );

                CREATE UNIQUE INDEX IF NOT EXISTS "app_versions_platform_version_key" ON "app_versions"("platform", "version");
                CREATE UNIQUE INDEX IF NOT EXISTS "app_versions_platform_versionCode_key" ON "app_versions"("platform", "versionCode");
              `;
            }
            
            // Executar cada comando SQL separadamente
            const commands = migrationSQL.split(';').filter((cmd: string) => cmd.trim().length > 0);
            
            for (const command of commands) {
              const trimmedCmd = command.trim();
              if (trimmedCmd) {
                try {
                  await db.$executeRawUnsafe(trimmedCmd);
                } catch (cmdError: any) {
                  // Ignorar erros de "already exists" ou "duplicate"
                  if (!cmdError.message?.includes('already exists') && 
                      !cmdError.message?.includes('duplicate') &&
                      !cmdError.message?.includes('duplicate_object')) {
                    console.warn('⚠️ Erro ao executar comando SQL:', cmdError.message);
                  }
                }
              }
            }
            
            console.log('✅ Migration de novas funcionalidades executada com sucesso');
            
            return res.status(200).json({
              success: true,
              message: 'Migration de novas funcionalidades executada com sucesso',
              tablesCreated: ['help_info', 'pets', 'vaccinations', 'app_versions']
            });
          } catch (migrationError: any) {
            console.error('❌ Erro ao executar migration de novas funcionalidades:', migrationError);
            return res.status(500).json({
              success: false,
              error: 'Erro ao executar migration',
              message: migrationError.message
            });
          }
        } else {
          // Migration original do CPF
          console.log('🔄 Executando migration para adicionar coluna CPF...');
          
          try {
            // Verificar se a coluna já existe
            const checkColumn = await db.$queryRaw`
              SELECT column_name 
              FROM information_schema.columns 
              WHERE table_name = 'users' AND column_name = 'cpf'
            ` as any[];
            
            if (checkColumn && checkColumn.length > 0) {
              console.log('✅ Coluna CPF já existe');
              return res.status(200).json({
                success: true,
                message: 'Coluna CPF já existe no banco de dados',
                alreadyExists: true
              });
            }
            
            // Adicionar coluna CPF
            await db.$executeRaw`
              ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "cpf" TEXT
            `;
            
            // Criar índice único para CPF
            await db.$executeRaw`
              CREATE UNIQUE INDEX IF NOT EXISTS "users_cpf_key" 
              ON "users"("cpf") WHERE "cpf" IS NOT NULL
            `;
            
            console.log('✅ Migration executada com sucesso - Coluna CPF adicionada');
            
            return res.status(200).json({
              success: true,
              message: 'Migration executada com sucesso - Coluna CPF adicionada ao banco de dados',
              alreadyExists: false
            });
          } catch (migrationError: any) {
            // Se a coluna já existe ou o índice já existe, isso é OK
            if (migrationError.message?.includes('already exists') || 
                migrationError.message?.includes('duplicate key')) {
              console.log('✅ Coluna ou índice já existe');
              return res.status(200).json({
                success: true,
                message: 'Coluna CPF ou índice já existe',
                alreadyExists: true
              });
            }
            
            console.error('❌ Erro ao executar migration:', migrationError);
            return res.status(500).json({
              success: false,
              error: 'Erro ao executar migration',
              message: migrationError.message
            });
          }
        }
      } catch (error: any) {
        console.error('❌ Erro ao executar migrations:', error);
        return res.status(500).json({ error: error?.message || 'Erro interno do servidor' });
      }
    }

    // 404 - Must be last, after all endpoints
    return res.status(404).json({ error: 'Not found', path });

  } catch (error: any) {
    console.error('❌ Error:', error?.message);
    return res.status(500).json({ error: error?.message || 'Internal error' });
  }
}

