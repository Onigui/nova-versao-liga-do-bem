/**
 * Testes de ataque: tenta "invadir" a API pelas rotas de verdade (api/index.ts), num Postgres limpo,
 * com a separação de ONGs ligada. Cada item é algo que um invasor tentaria; todos têm de falhar.
 *
 *  1. Rotas de administrador sem token, com token de membro, token falsificado, "alg none" e vencido
 *  2. Adivinhar senha (força bruta) no login do app e do painel → bloqueio depois de 5 erros
 *  3. Conta desativada / senha trocada → tokens antigos param de valer (inclusive no refresh)
 *  4. Uma ONG mexendo no que é da plataforma ou de outra ONG
 *  5. Um usuário mexendo no pet de outro (IDOR)
 *  6. Injeção de SQL em login e filtros
 *  7. Resposta de erro sem detalhe técnico do banco; CORS só para origens conhecidas
 *  8. Painel admin: dado digitado por usuário sempre passa por escHtml (contra XSS)
 *
 *   DATABASE_URL=… JWT_SECRET=… npx tsx scripts/security-smoke.ts
 */
process.env.MULTI_ORG_ISOLATION = 'on';

import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import { runAsSystem } from '../api/lib/tenant';
import { clearTenantCaches } from '../api/lib/tenantRequest';
import { revokeUserSessions, LOGIN_FAILS_PER_EMAIL } from '../api/lib/authGuard';

const JWT_SECRET = process.env.JWT_SECRET || '';
const failures: string[] = [];
let passed = 0;
function check(name: string, ok: boolean, detail?: any) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}${detail !== undefined ? ` → ${JSON.stringify(detail).slice(0, 400)}` : ''}`);
  }
}

type Res = { status: number; body: any };
async function call(handler: any, method: string, url: string, opts: { token?: string; org?: string; body?: any; ip?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': opts.ip || '10.0.0.1', ...(opts.headers || {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.org) headers['x-org'] = opts.org;
  const [, qs] = url.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  const req: any = { method, url, headers, body: opts.body ?? (method === 'GET' ? undefined : {}), query };
  return new Promise((resolve) => {
    let status = 200;
    const res: any = {
      statusCode: 200,
      setHeader() { return res; },
      getHeader() { return undefined; },
      status(c: number) { status = c; res.statusCode = c; return res; },
      json(b: any) { resolve({ status, body: b }); return res; },
      send(b: any) { resolve({ status, body: b }); return res; },
      end(b?: any) { resolve({ status, body: b ?? null }); return res; },
      writeHead(c: number) { status = c; return res; },
      redirect(c: number) { status = c; resolve({ status, body: null }); return res; },
    };
    Promise.resolve(handler(req, res)).catch((e: any) => resolve({ status: 599, body: String(e?.message || e) }));
  });
}

const tok = (p: Record<string, any>, opts: jwt.SignOptions = { expiresIn: '1h' }) => jwt.sign(p, JWT_SECRET, opts);
const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function main() {
  if (!process.env.DATABASE_URL || !JWT_SECRET) {
    console.log('DATABASE_URL e JWT_SECRET são obrigatórios');
    process.exit(1);
  }
  const mod: any = await import('../api/index');
  const handler = mod.default;
  const db = new PrismaClient();

  const warm = await call(handler, 'GET', '/api/health');
  check('servidor sobe', warm.status < 500, warm);

  const n = Date.now();
  const id = (s: string) => `${s}_${n}`;
  const U = { ana: id('u_ana'), bia: id('u_bia'), admin: id('u_admin'), testeAdmin: id('u_tadmin'), gui: id('u_gui') };
  const E = { ana: `ana${n}@liga.test`, bia: `bia${n}@liga.test`, admin: `admin${n}@liga.test`, testeAdmin: `admin${n}@teste.test`, gui: `gui${n}@liga.test` };
  const SENHA = 'Senha-Certa-123';
  const hash = await bcrypt.hash(SENHA, 4);

  await runAsSystem(async () => {
    await db.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, name, status, city, state, "createdAt", "updatedAt")
       VALUES ('org_teste', 'ong-teste', 'ONG Teste', 'ACTIVE', 'Botucatu', 'SP', NOW(), NOW()) ON CONFLICT (id) DO NOTHING`,
    );
    const users: [string, string, string, string, string | null][] = [
      [U.ana, E.ana, 'MEMBER', 'org_liga', null],
      [U.bia, E.bia, 'MEMBER', 'org_liga', null],
      [U.gui, E.gui, 'MEMBER', 'org_liga', null],
      [U.admin, E.admin, 'ADMIN', 'org_liga', 'GESTOR'],
      [U.testeAdmin, E.testeAdmin, 'ADMIN', 'org_teste', 'GESTOR'],
    ];
    for (const [uid, email, role, orgId, scope] of users) {
      await db.$executeRawUnsafe(
        `INSERT INTO users (id, email, password, name, role, "isActive", "orgId", "adminScope", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5::"UserRole", true, $6, $7, NOW(), NOW())`,
        uid, email, hash, `Pessoa ${email.split('@')[0]}`, role, orgId, scope,
      );
    }
  });
  clearTenantCaches();

  const T = {
    ana: tok({ userId: U.ana, email: E.ana, role: 'MEMBER', orgId: 'org_liga' }),
    bia: tok({ userId: U.bia, email: E.bia, role: 'MEMBER', orgId: 'org_liga' }),
    admin: tok({ userId: U.admin, email: E.admin, role: 'ADMIN', orgId: 'org_liga' }),
    testeAdmin: tok({ userId: U.testeAdmin, email: E.testeAdmin, role: 'ADMIN', orgId: 'org_teste' }),
  };

  // ------------------------------------------------------------ 1. rotas de administrador
  console.log('\n1. Rotas de administrador');
  const adminRoutes: [string, string][] = [
    ['GET', '/api/admin/members'],
    ['GET', '/api/admin/donations'],
    ['GET', '/api/admin/dashboard'],
    ['GET', '/api/notifications/admin/stats'],
    ['POST', '/api/admin/app/upload-apk'],
    ['GET', '/api/platform/orgs'],
  ];
  const forged = jwt.sign({ userId: U.ana, email: E.ana, role: 'ADMIN', orgId: 'org_liga' }, 'segredo-errado-de-quem-quer-invadir-0123456789');
  const algNone = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ userId: U.ana, email: E.ana, role: 'ADMIN', orgId: 'org_liga' })}.`;
  const expiredAdmin = tok({ userId: U.admin, email: E.admin, role: 'ADMIN', orgId: 'org_liga', exp: Math.floor(Date.now() / 1000) - 60 }, {});
  for (const [m, r] of adminRoutes) {
    const none = await call(handler, m, r);
    const member = await call(handler, m, r, { token: T.ana });
    const fake = await call(handler, m, r, { token: forged });
    const nalg = await call(handler, m, r, { token: algNone });
    const old = await call(handler, m, r, { token: expiredAdmin });
    const xAdmin = await call(handler, m, r, { headers: { 'x-admin-token': forged } });
    const all = [none, member, fake, nalg, old, xAdmin];
    check(`${m} ${r}: sem token, membro, falsificado, alg none, vencido e X-Admin-Token falso → recusado`,
      all.every((x) => x.status === 401 || x.status === 403), all.map((x) => x.status));
  }
  const demo = await call(handler, 'GET', '/api/admin/members', { headers: { 'x-admin-token': 'demo-token-123' } });
  check('token "demo" não abre o painel (ALLOW_DEMO_ADMIN desligado)', demo.status === 401, demo.status);
  const okAdmin = await call(handler, 'GET', '/api/admin/members', { token: T.admin });
  check('administrador de verdade entra', okAdmin.status === 200, okAdmin.status);

  // ------------------------------------------------------------ 2. força bruta
  console.log('\n2. Adivinhar senha');
  const ip = '203.0.113.7';
  for (let i = 0; i < LOGIN_FAILS_PER_EMAIL; i++) {
    await call(handler, 'POST', '/api/auth/login', { ip, body: { email: E.bia, password: `chute-${i}` } });
  }
  const blocked = await call(handler, 'POST', '/api/auth/login', { ip: '198.51.100.9', body: { email: E.bia, password: SENHA } });
  check(`depois de ${LOGIN_FAILS_PER_EMAIL} senhas erradas o login fica bloqueado (até com a senha certa, de outro IP)`, blocked.status === 429, blocked);
  const other = await call(handler, 'POST', '/api/auth/login', { ip, body: { email: E.ana, password: SENHA } });
  check('outra pessoa continua entrando normalmente', other.status === 200 && !!other.body?.token, other.status);
  check('resposta do login não traz a senha nem o hash', !JSON.stringify(other.body || {}).includes('$2'), Object.keys(other.body?.user || {}));
  const unknown = await call(handler, 'POST', '/api/auth/login', { ip: '198.51.100.10', body: { email: `ninguem${n}@x.test`, password: 'x' } });
  const wrong = await call(handler, 'POST', '/api/auth/login', { ip: '198.51.100.11', body: { email: E.gui, password: 'errada' } });
  check('e-mail inexistente e senha errada dão a mesma resposta (não revela quem tem conta)',
    unknown.status === 401 && wrong.status === 401 && unknown.body?.error === wrong.body?.error, [unknown.body, wrong.body]);
  for (let i = 0; i < LOGIN_FAILS_PER_EMAIL; i++) {
    await call(handler, 'POST', '/api/admin/login', { ip, body: { email: E.admin, password: `chute-${i}` } });
  }
  const admBlocked = await call(handler, 'POST', '/api/admin/login', { ip: '198.51.100.12', body: { email: E.admin, password: SENHA } });
  check('painel: força bruta também bloqueia', admBlocked.status === 429, admBlocked.status);
  const fpEnum1 = await call(handler, 'POST', '/api/auth/forgot-password', { ip: '198.51.100.13', body: { email: `ninguem${n}@x.test` } });
  const fpEnum2 = await call(handler, 'POST', '/api/auth/forgot-password', { ip: '198.51.100.13', body: { email: E.gui } });
  check('"esqueci a senha" responde igual para quem tem e quem não tem conta', fpEnum1.status === fpEnum2.status && fpEnum1.body?.message === fpEnum2.body?.message, [fpEnum1, fpEnum2]);

  // ------------------------------------------------------------ 3. sessões encerradas
  console.log('\n3. Sessão encerrada');
  const guiLogin = await call(handler, 'POST', '/api/auth/login', { ip: '198.51.100.20', body: { email: E.gui, password: SENHA } });
  const guiTok = guiLogin.body?.token;
  const prof1 = await call(handler, 'GET', '/api/user/profile', { token: guiTok });
  check('token novo funciona', prof1.status === 200, prof1.status);
  // senha trocada: token emitido antes da troca para de valer
  const oldTok = tok({ userId: U.gui, email: E.gui, role: 'MEMBER', orgId: 'org_liga', iat: Math.floor(Date.now() / 1000) - 120 });
  await revokeUserSessions(db, U.gui);
  const prof2 = await call(handler, 'GET', '/api/user/profile', { token: oldTok });
  check('senha trocada: token antigo é recusado', prof2.status === 401 && prof2.body?.code === 'SESSION_REVOKED', prof2);
  const ref2 = await call(handler, 'POST', '/api/auth/refresh', { token: oldTok });
  check('senha trocada: token antigo não renova', ref2.status === 401, ref2);
  const relog = await call(handler, 'POST', '/api/auth/login', { ip: '198.51.100.21', body: { email: E.gui, password: SENHA } });
  const prof3 = await call(handler, 'GET', '/api/user/profile', { token: relog.body?.token });
  check('entrando de novo funciona', prof3.status === 200, prof3.status);
  // conta desativada pelo administrador
  const deact = await call(handler, 'PUT', `/api/admin/members/${U.bia}`, { token: T.admin, body: { isActive: false } });
  check('administrador desativa a conta', deact.status === 200, deact);
  const biaProf = await call(handler, 'GET', '/api/user/profile', { token: T.bia });
  check('conta desativada: token que já existia para de valer', biaProf.status === 401, biaProf);
  const biaRef = await call(handler, 'POST', '/api/auth/refresh', { token: T.bia });
  check('conta desativada: não renova', biaRef.status === 401, biaRef);

  // ------------------------------------------------------------ 4. ONG x plataforma x outra ONG
  console.log('\n4. Separação entre ONGs e plataforma');
  for (const [m, r] of [['POST', '/api/admin/app/upload-apk'], ['GET', '/api/platform/orgs'], ['POST', '/api/admin/app/versions']] as [string, string][]) {
    const x = await call(handler, m, r, { token: T.testeAdmin, body: {} });
    check(`administrador de outra ONG não usa rota da plataforma: ${m} ${r}`, x.status === 403 || x.status === 401, x.status);
  }
  const tMembers = await call(handler, 'GET', '/api/admin/members', { token: T.testeAdmin });
  const leak = JSON.stringify(tMembers.body || {}).includes(E.ana);
  check('administrador de outra ONG não vê os membros da Liga', tMembers.status === 200 && !leak, { status: tMembers.status, leak });
  const tEdit = await call(handler, 'PUT', `/api/admin/members/${U.ana}`, { token: T.testeAdmin, body: { name: 'Hackeado' } });
  check('administrador de outra ONG não edita membro da Liga', tEdit.status === 404 || tEdit.status === 403, tEdit);
  const spoof = await call(handler, 'GET', '/api/admin/members', { token: T.testeAdmin, headers: { 'x-org-id': 'org_liga' } });
  check('cabeçalho X-Org-Id não deixa uma ONG entrar na outra', !JSON.stringify(spoof.body || {}).includes(E.ana), spoof.status);

  // ------------------------------------------------------------ 5. IDOR
  console.log('\n5. Dados de outra pessoa');
  const pet = await call(handler, 'POST', '/api/user/pets', { token: T.ana, body: { name: 'Thor', species: 'DOG' } });
  const petId = pet.body?.pet?.id || pet.body?.id;
  check('Ana cadastra o pet dela', (pet.status === 200 || pet.status === 201) && !!petId, pet);
  const guiTok2 = relog.body?.token;
  const see = await call(handler, 'GET', `/api/user/pets/${petId}`, { token: guiTok2 });
  const edit = await call(handler, 'PUT', `/api/user/pets/${petId}`, { token: guiTok2, body: { name: 'Roubado' } });
  const del = await call(handler, 'DELETE', `/api/user/pets/${petId}`, { token: guiTok2 });
  check('outra pessoa não vê, não edita e não apaga o pet da Ana', [see, edit, del].every((x) => x.status === 404 || x.status === 403), [see.status, edit.status, del.status]);
  const vac = await call(handler, 'POST', `/api/user/pets/${petId}/vaccinations`, { token: guiTok2, body: { vaccineName: 'V10', applicationDate: '2026-12-01' } });
  const vacs = await call(handler, 'GET', `/api/user/pets/${petId}/vaccinations`, { token: guiTok2 });
  check('outra pessoa não lê nem lança vacina no pet da Ana', vac.status >= 400 && vacs.status >= 400, [vac.status, vacs.status]);
  const still = await call(handler, 'GET', `/api/user/pets/${petId}`, { token: T.ana });
  check('pet da Ana continua intacto', still.status === 200 && JSON.stringify(still.body).includes('Thor'), still.status);

  // ------------------------------------------------------------ 6. injeção de SQL
  console.log('\n6. Injeção de SQL');
  const sqli = await call(handler, 'POST', '/api/auth/login', { ip: '198.51.100.30', body: { email: `' OR '1'='1' --`, password: `' OR '1'='1` } });
  check('login com injeção de SQL não entra', sqli.status === 401 || sqli.status === 400, sqli);
  const sqli2 = await call(handler, 'GET', `/api/admin/donations?status=${encodeURIComponent("' OR 1=1; DROP TABLE users; --")}`, { token: T.admin });
  check('filtro com injeção de SQL é ignorado (lista normal, sem erro)', sqli2.status === 200 && Array.isArray(sqli2.body?.donations), sqli2.status);
  const stillUsers: any[] = await runAsSystem(() => db.$queryRawUnsafe(`SELECT COUNT(*)::int AS c FROM users`));
  check('tabela de usuários continua lá', (stillUsers[0]?.c || 0) >= 5, stillUsers);

  // ------------------------------------------------------------ 7. erros e CORS
  console.log('\n7. Mensagens de erro e CORS');
  const clean = mod.sanitizeErrorBody(500, { error: 'Invalid `prisma.user.findUnique()` invocation: column "x" does not exist', detail: 'stack...', ok: false });
  check('erro técnico do banco vira mensagem genérica', clean.error === 'Erro interno do servidor' && clean.detail === undefined && clean.ok === false, clean);
  const friendly = mod.sanitizeErrorBody(500, { error: 'Não foi possível cadastrar a empresa.' });
  check('mensagem amigável continua igual', friendly.error === 'Não foi possível cadastrar a empresa.', friendly);
  const allowed = mod.corsOriginAllowed;
  check('CORS aceita o painel e o site', allowed('https://nova-versao-liga-do-bem-admin.vercel.app') && allowed('https://sociong.com.br') && allowed('http://localhost:8081'));
  check('CORS recusa site de fora e imitação', !allowed('https://evil.com') && !allowed('https://vercel.app.evil.com') && !allowed('https://x.vercel.app.evil.com') && !allowed('https://localhost.evil.com') && !allowed('http://sociong.com.br'));

  // ------------------------------------------------------------ 8. XSS no painel
  console.log('\n8. Painel admin contra XSS');
  const adminHtml = fs.readFileSync(path.resolve(__dirname, '../../admin/index.html'), 'utf8');
  const USER_FIELDS = /\b(member|user|m\.user|v\.user|a\.user|payment|reg|company|c|d|q|animal|info|item|event|n|r)\??\.(name|email|phone|userName|donorName|description|address|city|title|place|breed|whatsapp|notes|message|comment)\b/;
  const bad: string[] = [];
  adminHtml.split('\n').forEach((line, i) => {
    if (/alert\(|confirm\(|textContent|console\./.test(line)) return;
    for (const m of line.matchAll(/\$\{([^{}]*)\}/g)) {
      const e = m[1];
      // Em "cond ? a : b" só o que é mostrado (depois do " ? ") importa; a condição não vai para a tela
      const shown = e.includes(' ? ') ? e.slice(e.indexOf(' ? ') + 3) : e;
      if (USER_FIELDS.test(shown) && !/esc(Html|Attr)?\(|encodeURIComponent|\.map\(escHtml\)/.test(e)) bad.push(`linha ${i + 1}: \${${e.slice(0, 60)}}`);
    }
  });
  check('todo dado de usuário no painel passa por escHtml', bad.length === 0, bad.slice(0, 10));
  check('escHtml existe desde o início da página (function, não const)', /function escHtml\(/.test(adminHtml));

  // ------------------------------------------------------------
  console.log(`\n${passed} ok, ${failures.length} falha(s)`);
  await db.$disconnect();
  if (failures.length) {
    console.log('Falharam:\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
