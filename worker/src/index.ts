import {
  constantTimeEqual,
  hashPasswordArgon2id,
  randomHex,
  sha256Hex,
  verifyPasswordArgon2id,
} from './crypto';
import { calculateCorreiosShipping } from './correios';
import type {
  AdminUserRow,
  CategoryRow,
  Env,
  ProductImageMetaRow,
  ProductRow,
  SessionRow,
} from './types';
import {
  CartQuoteSchema,
  CategoryDeleteSchema,
  CategoryReorderSchema,
  CategorySchema,
  CategoryUpdateSchema,
  ChangePasswordSchema,
  LoginSchema,
  ProductDeleteSchema,
  ProductSchema,
  ProductToggleSchema,
  SettingsSchema,
  SetupSchema,
  ShippingQuoteSchema,
} from './validation';
import { validateAndSanitizeWebp } from './webp';

const SESSION_COOKIE = 'kissia_session';
const SESSION_TTL_MS = 60 * 60 * 1000;

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

async function computeProductContentHash(data: {
  categoryId: string;
  name: string;
  brand: string;
  priceCents: number;
  sizeType: 'ml' | 'none';
  sizes: string[];
  isUnique: boolean;
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  description: string;
  imageHashes: string[];
}): Promise<string> {
  const normText = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const canonical = {
    categoryId: data.categoryId.trim(),
    name: normText(data.name),
    brand: normText(data.brand),
    priceCents: data.priceCents,
    sizeType: data.sizeType,
    sizes: data.sizeType === 'none' ? [] : data.sizes.map((s) => normText(s)).filter(Boolean),
    isUnique: data.isUnique,
    weightGrams: data.weightGrams,
    lengthCm: data.lengthCm,
    widthCm: data.widthCm,
    heightCm: data.heightCm,
    description: normText(data.description),
    imageHashes: data.imageHashes.map((h) => h.trim().toLowerCase()).filter(Boolean),
  };
  return sha256Hex(JSON.stringify(canonical));
}

function getClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    '0.0.0.0'
  );
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function isAllowedOrigin(origin: string | null, env: Env, allowAdmin: boolean, allowCatalog: boolean): string | null {
  if (!origin) return null;
  const catalogOrigin = env.CATALOG_ORIGIN || 'https://kissiaperfumes.pages.dev';
  const adminOrigin = env.ADMIN_ORIGIN || 'https://kissiaperfumes-admin.pages.dev';
  if (allowCatalog && origin === catalogOrigin) return origin;
  if (allowAdmin && origin === adminOrigin) return origin;
  return null;
}

function baseSecurityHeaders(isAdminRoute: boolean): Record<string, string> {
  return {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': isAdminRoute ? 'no-referrer' : 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...(isAdminRoute ? { 'X-Frame-Options': 'DENY' } : {}),
  };
}

function jsonResponse(
  data: unknown,
  status: number,
  request: Request,
  env: Env,
  opts: { allowCatalog?: boolean; allowAdmin?: boolean; extraHeaders?: Record<string, string> } = {}
): Response {
  const origin = request.headers.get('Origin');
  const allowedOrigin = isAllowedOrigin(
    origin,
    env,
    Boolean(opts.allowAdmin),
    Boolean(opts.allowCatalog)
  );
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...baseSecurityHeaders(Boolean(opts.allowAdmin && !opts.allowCatalog)),
    ...(opts.extraHeaders || {}),
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Vary'] = 'Origin';
    if (opts.allowAdmin) {
      headers['Access-Control-Allow-Credentials'] = 'true';
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

async function checkRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowMs: number
): Promise<boolean> {
  const now = Date.now();
  const row = await db
    .prepare('SELECT count, reset_at FROM rate_limits WHERE key = ?')
    .bind(key)
    .first<{ count: number; reset_at: number }>();

  if (!row || row.reset_at <= now) {
    await db
      .prepare(
        'INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = excluded.reset_at'
      )
      .bind(key, now + windowMs)
      .run();
    return true;
  }

  if (row.count >= limit) {
    return false;
  }

  await db
    .prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?')
    .bind(key)
    .run();
  return true;
}

async function recordAudit(db: D1Database, action: string, targetId: string | null, ip: string): Promise<void> {
  const ipHash = (await sha256Hex(ip)).slice(0, 16);
  await db
    .prepare('INSERT INTO audit_logs (id, action, target_id, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(randomHex(12), action, targetId, ipHash, Date.now())
    .run();
}

async function getSetting(db: D1Database, key: string): Promise<string> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return row?.value || '';
}

async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )
    .bind(key, value, Date.now())
    .run();
}

async function getOrCreateSessionSecret(db: D1Database): Promise<string> {
  let secret = await getSetting(db, 'session_secret');
  if (!secret) {
    secret = randomHex(32);
    await db
      .prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      .bind('session_secret', secret, Date.now())
      .run();
    secret = await getSetting(db, 'session_secret');
  }
  return secret;
}

async function hashSessionToken(db: D1Database, rawToken: string): Promise<string> {
  const secret = await getSetting(db, 'session_secret');
  return sha256Hex(`${secret}:${rawToken}`);
}

async function getAuthenticatedSession(
  request: Request,
  env: Env
): Promise<{ session: SessionRow; user: AdminUserRow } | null> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken || rawToken.length < 32) return null;

  const tokenHash = await hashSessionToken(env.DB, rawToken);
  const now = Date.now();
  const session = await env.DB
    .prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(tokenHash, now)
    .first<SessionRow>();

  if (!session) return null;

  const user = await env.DB
    .prepare('SELECT * FROM admin_users WHERE id = ?')
    .bind(session.user_id)
    .first<AdminUserRow>();

  if (!user) return null;
  return { session, user };
}

async function requireAdminWrite(
  request: Request,
  env: Env
): Promise<{ session: SessionRow; user: AdminUserRow } | Response> {
  const auth = await getAuthenticatedSession(request, env);
  if (!auth) {
    return jsonResponse({ error: 'Não autorizado.' }, 401, request, env, { allowAdmin: true });
  }

  const csrfHeader = request.headers.get('X-CSRF-Token') || '';
  const csrfValid = await constantTimeEqual(csrfHeader, auth.session.csrf_token);
  if (!csrfValid) {
    return jsonResponse({ error: 'Sessão inválida.' }, 403, request, env, { allowAdmin: true });
  }

  const origin = request.headers.get('Origin');
  const adminOrigin = env.ADMIN_ORIGIN || 'https://kissiaperfumes-admin.pages.dev';
  if (origin && origin !== adminOrigin && !origin.endsWith('.pages.dev')) {
    return jsonResponse({ error: 'Origem não permitida.' }, 403, request, env, { allowAdmin: true });
  }

  const ip = getClientIp(request);
  const allowed = await checkRateLimit(env.DB, `write:${ip}`, 40, 60_000);
  if (!allowed) {
    return jsonResponse({ error: 'Muitas requisições. Tente novamente em instantes.' }, 429, request, env, {
      allowAdmin: true,
    });
  }

  return auth;
}

async function createUserSession(db: D1Database, userId: string): Promise<{ rawToken: string; csrfToken: string }> {
  const now = Date.now();
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
  await getOrCreateSessionSecret(db);

  const rawToken = randomHex(32);
  const tokenHash = await hashSessionToken(db, rawToken);
  const csrfToken = randomHex(24);
  const sessionId = `ses-${randomHex(8)}`;

  await db
    .prepare(
      'INSERT INTO sessions (id, token_hash, csrf_token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(sessionId, tokenHash, csrfToken, userId, now + SESSION_TTL_MS, now)
    .run();

  return { rawToken, csrfToken };
}

async function loadProductsWithImages(db: D1Database, onlyActive: boolean) {
  const catQuery = onlyActive
    ? 'SELECT * FROM categories WHERE active = 1 ORDER BY is_featured DESC, sort_order ASC, name ASC'
    : 'SELECT * FROM categories ORDER BY is_featured DESC, sort_order ASC, name ASC';
  const prodQuery = onlyActive
    ? 'SELECT * FROM products WHERE active = 1 ORDER BY is_featured DESC, sort_order ASC, created_at DESC'
    : 'SELECT * FROM products ORDER BY is_featured DESC, sort_order ASC, created_at DESC';

  const [catsRes, prodsRes, imgsRes] = await Promise.all([
    db.prepare(catQuery).all<CategoryRow>(),
    db.prepare(prodQuery).all<ProductRow>(),
    db
      .prepare('SELECT id, product_id, byte_size, width, height, sort_order FROM product_images ORDER BY sort_order ASC, created_at ASC')
      .all<ProductImageMetaRow>(),
  ]);

  const imagesByProduct = new Map<string, Array<{ id: string; url: string; byteSize: number; width: number; height: number }>>();
  for (const img of imgsRes.results) {
    const list = imagesByProduct.get(img.product_id) || [];
    list.push({
      id: img.id,
      url: `/api/images/${img.id}`,
      byteSize: img.byte_size,
      width: img.width,
      height: img.height,
    });
    imagesByProduct.set(img.product_id, list);
  }

  const productsByCategory = new Map<string, Array<Record<string, unknown>>>();
  for (const p of prodsRes.results) {
    let sizes: string[] = [];
    try {
      const parsed = JSON.parse(p.sizes_json);
      if (Array.isArray(parsed)) sizes = parsed.map(String);
    } catch {
      sizes = [];
    }
    const sizeType = p.size_type === 'none' ? 'none' : 'ml';
    const item = {
      id: p.id,
      categoryId: p.category_id,
      name: p.name,
      brand: p.brand,
      priceCents: p.price_cents,
      sizeType,
      sizes: sizeType === 'none' ? [] : sizes,
      isUnique: p.is_unique === 1,
      isFeatured: p.is_featured === 1,
      weightGrams: p.weight_grams,
      lengthCm: p.length_cm,
      widthCm: p.width_cm,
      heightCm: p.height_cm,
      description: p.description,
      active: Boolean(p.active),
      sortOrder: p.sort_order,
      images: imagesByProduct.get(p.id) || [],
    };
    const list = productsByCategory.get(p.category_id) || [];
    list.push(item);
    productsByCategory.set(p.category_id, list);
  }

  const categories = catsRes.results.map((c) => ({
    id: c.id,
    name: c.name,
    slug: c.slug,
    subtitle: c.subtitle,
    sortOrder: c.sort_order,
    isFeatured: Boolean(c.is_featured),
    active: Boolean(c.active),
    products: productsByCategory.get(c.id) || [],
  }));

  return onlyActive ? categories.filter((c) => c.products.length > 0) : categories;
}

async function parseJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 64 * 1024) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return JSON.parse(text);
}

function progressiveLockMs(failedCount: number): number {
  if (failedCount >= 10) return 30 * 60_000;
  if (failedCount >= 7) return 10 * 60_000;
  if (failedCount >= 5) return 2 * 60_000;
  if (failedCount >= 3) return 30_000;
  return 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    const isAdminOrAuth = path.startsWith('/api/admin') || path.startsWith('/api/auth');

    if (method === 'OPTIONS') {
      const origin = request.headers.get('Origin');
      const allowed = isAllowedOrigin(origin, env, isAdminOrAuth, !isAdminOrAuth);
      const headers: Record<string, string> = {
        'Access-Control-Allow-Methods': isAdminOrAuth
          ? 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
          : 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-CSRF-Token',
        'Access-Control-Max-Age': '86400',
      };
      if (allowed) {
        headers['Access-Control-Allow-Origin'] = allowed;
        headers['Vary'] = 'Origin';
        if (isAdminOrAuth) headers['Access-Control-Allow-Credentials'] = 'true';
      }
      return new Response(null, { status: 204, headers });
    }

    try {
      // Public Image BLOB delivery from D1
      if (method === 'GET' && path.startsWith('/api/images/')) {
        const imageId = path.slice('/api/images/'.length).trim();
        if (!/^[a-zA-Z0-9_-]{6,64}$/.test(imageId)) {
          return new Response('Not found', { status: 404, headers: baseSecurityHeaders(false) });
        }
        const row = await env.DB
          .prepare('SELECT image_blob FROM product_images WHERE id = ?')
          .bind(imageId)
          .first<{ image_blob: ArrayBuffer | Uint8Array | number[] }>();

        if (!row || !row.image_blob) {
          return new Response('Not found', { status: 404, headers: baseSecurityHeaders(false) });
        }

        const bytes =
          row.image_blob instanceof Uint8Array
            ? row.image_blob
            : new Uint8Array(row.image_blob);

        return new Response(bytes.slice().buffer, {
          status: 200,
          headers: {
            'Content-Type': 'image/webp',
            'Cache-Control': 'public, max-age=604800, immutable',
            ...baseSecurityHeaders(false),
          },
        });
      }

      // Public Catalog (active categories with active products only)
      if (method === 'GET' && path === '/api/catalog') {
        const categories = await loadProductsWithImages(env.DB, true);
        return jsonResponse({ categories }, 200, request, env, { allowCatalog: true });
      }

      // Public Shipping Quote (PAC 04510 / SEDEX 04014)
      if (method === 'POST' && path === '/api/shipping/quote') {
        const ip = getClientIp(request);
        const allowed = await checkRateLimit(env.DB, `ship:${ip}`, 20, 60_000);
        if (!allowed) {
          return jsonResponse(
            { error: 'Limite de consultas de frete atingido. Aguarde um minuto.' },
            429,
            request,
            env,
            { allowCatalog: true }
          );
        }

        const raw = await parseJsonBody(request);
        const parsed = ShippingQuoteSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'CEP ou itens inválidos.' }, 400, request, env, { allowCatalog: true });
        }

        const productItems: Array<{ product: ProductRow; qty: number }> = [];
        for (const item of parsed.data.items) {
          const product = await env.DB
            .prepare('SELECT * FROM products WHERE id = ? AND active = 1')
            .bind(item.productId)
            .first<ProductRow>();
          if (!product) {
            return jsonResponse({ error: 'Produto indisponível.' }, 404, request, env, { allowCatalog: true });
          }
          productItems.push({ product, qty: item.qty });
        }

        const cepOrigem = await getSetting(env.DB, 'cep_origem');
        const quote = await calculateCorreiosShipping(env, cepOrigem, parsed.data.cepDestino, productItems);
        return jsonResponse(quote, 200, request, env, { allowCatalog: true });
      }

      // Public Cart Quote (server-verified totals, zero persistence)
      if (method === 'POST' && path === '/api/cart/quote') {
        const ip = getClientIp(request);
        const allowed = await checkRateLimit(env.DB, `cart:${ip}`, 30, 60_000);
        if (!allowed) {
          return jsonResponse({ error: 'Muitas requisições.' }, 429, request, env, { allowCatalog: true });
        }

        const raw = await parseJsonBody(request);
        const parsed = CartQuoteSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Dados do carrinho inválidos.' }, 400, request, env, { allowCatalog: true });
        }

        const verifiedItems: Array<{
          productId: string;
          name: string;
          brand: string;
          size: string;
          qty: number;
          unitPriceCents: number;
          subtotalCents: number;
        }> = [];
        const shippingProducts: Array<{ product: ProductRow; qty: number }> = [];
        let itemsSubtotalCents = 0;

        for (const item of parsed.data.items) {
          const product = await env.DB
            .prepare('SELECT * FROM products WHERE id = ? AND active = 1')
            .bind(item.productId)
            .first<ProductRow>();

          if (!product) {
            return jsonResponse({ error: 'Um item do carrinho não está mais disponível.' }, 404, request, env, {
              allowCatalog: true,
            });
          }

          let sizes: string[] = [];
          try {
            sizes = JSON.parse(product.sizes_json);
          } catch {
            sizes = [];
          }
          const sizeType = product.size_type === 'none' ? 'none' : 'ml';
          const effectiveSize = sizeType === 'none' ? '' : item.size;
          if (sizeType === 'ml' && !sizes.includes(effectiveSize)) {
            return jsonResponse({ error: 'Tamanho selecionado inválido.' }, 400, request, env, {
              allowCatalog: true,
            });
          }

          const effectiveQty = product.is_unique ? 1 : item.qty;
          const subtotalCents = product.price_cents * effectiveQty;
          itemsSubtotalCents += subtotalCents;
          verifiedItems.push({
            productId: product.id,
            name: product.name,
            brand: product.brand,
            size: effectiveSize,
            qty: effectiveQty,
            unitPriceCents: product.price_cents,
            subtotalCents,
          });
          shippingProducts.push({ product, qty: effectiveQty });
        }

        let shipping: Awaited<ReturnType<typeof calculateCorreiosShipping>> | null = null;
        let selectedShipping: { code: string; serviceName: string; priceCents: number; deliveryDays: number | null } | null =
          null;

        if (parsed.data.cepDestino) {
          const cepOrigem = await getSetting(env.DB, 'cep_origem');
          shipping = await calculateCorreiosShipping(env, cepOrigem, parsed.data.cepDestino, shippingProducts);
          if (shipping.available && parsed.data.shippingCode) {
            selectedShipping =
              shipping.options.find((opt) => opt.code === parsed.data.shippingCode) || null;
          }
        }

        const grandTotalCents = itemsSubtotalCents + (selectedShipping?.priceCents || 0);
        return jsonResponse(
          {
            items: verifiedItems,
            itemsSubtotalCents,
            shipping,
            selectedShipping,
            grandTotalCents,
          },
          200,
          request,
          env,
          { allowCatalog: true }
        );
      }

      // Admin Session & First-Access Setup Status
      if (method === 'GET' && path === '/api/auth/me') {
        const ownerCountRow = await env.DB
          .prepare('SELECT COUNT(*) as total FROM admin_users')
          .first<{ total: number }>();
        const needsSetup = (ownerCountRow?.total || 0) === 0;

        if (needsSetup) {
          return jsonResponse({ needsSetup: true, authenticated: false }, 200, request, env, {
            allowAdmin: true,
          });
        }

        const auth = await getAuthenticatedSession(request, env);
        if (!auth) {
          return jsonResponse({ needsSetup: false, authenticated: false }, 200, request, env, {
            allowAdmin: true,
          });
        }

        return jsonResponse(
          {
            needsSetup: false,
            authenticated: true,
            email: auth.user.email,
            csrfToken: auth.session.csrf_token,
          },
          200,
          request,
          env,
          { allowAdmin: true }
        );
      }

      // First-Access Owner Account Setup (permanently disabled after first owner)
      if (method === 'POST' && path === '/api/auth/setup') {
        const ip = getClientIp(request);
        const ipAllowed = await checkRateLimit(env.DB, `setup_ip:${ip}`, 10, 60_000);
        if (!ipAllowed) {
          return jsonResponse({ error: 'Operação bloqueada temporariamente.' }, 429, request, env, {
            allowAdmin: true,
          });
        }

        const countRow = await env.DB
          .prepare('SELECT COUNT(*) as total FROM admin_users')
          .first<{ total: number }>();
        if ((countRow?.total || 0) > 0) {
          return jsonResponse({ error: 'Não foi possível concluir a solicitação.' }, 403, request, env, {
            allowAdmin: true,
          });
        }

        const raw = await parseJsonBody(request);
        const parsed = SetupSchema.safeParse(raw);
        if (!parsed.success) {
          const confirmMismatch = parsed.error.issues.some((i) => i.path.includes('confirmPassword'));
          const msg = confirmMismatch
            ? 'As senhas não conferem.'
            : 'A senha precisa ter 12 caracteres, com letras, números e símbolos.';
          return jsonResponse({ error: msg }, 400, request, env, { allowAdmin: true });
        }

        const normalizedEmail = parsed.data.email.toLowerCase();
        const passwordHash = await hashPasswordArgon2id(parsed.data.password);
        const now = Date.now();
        const newUserId = `adm-${randomHex(8)}`;

        await getOrCreateSessionSecret(env.DB);

        const insertRes = await env.DB
          .prepare(
            `INSERT INTO admin_users (id, email, password_hash, must_change_password, failed_attempts, locked_until, created_at, updated_at)
             SELECT ?, ?, ?, 0, 0, 0, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM admin_users)`
          )
          .bind(newUserId, normalizedEmail, passwordHash, now, now)
          .run();

        if (!insertRes.meta.changes) {
          return jsonResponse({ error: 'Não foi possível concluir a solicitação.' }, 403, request, env, {
            allowAdmin: true,
          });
        }

        const { rawToken, csrfToken } = await createUserSession(env.DB, newUserId);
        await recordAudit(env.DB, 'owner_setup_created', newUserId, ip);

        const cookie = `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=3600`;
        return jsonResponse(
          {
            authenticated: true,
            email: normalizedEmail,
            csrfToken,
          },
          201,
          request,
          env,
          { allowAdmin: true, extraHeaders: { 'Set-Cookie': cookie } }
        );
      }

      // Admin Login (progressive rate limit by IP and account)
      if (method === 'POST' && path === '/api/auth/login') {
        const ip = getClientIp(request);
        const ipAllowed = await checkRateLimit(env.DB, `login_ip:${ip}`, 10, 60_000);
        if (!ipAllowed) {
          return jsonResponse({ error: 'Muitas tentativas. Aguarde antes de tentar novamente.' }, 429, request, env, {
            allowAdmin: true,
          });
        }

        const raw = await parseJsonBody(request);
        const parsed = LoginSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
        }

        const normalizedEmail = parsed.data.email.toLowerCase();
        const acctAllowed = await checkRateLimit(env.DB, `login_acct:${normalizedEmail}`, 12, 15 * 60_000);
        if (!acctAllowed) {
          return jsonResponse({ error: 'Muitas tentativas. Aguarde antes de tentar novamente.' }, 429, request, env, {
            allowAdmin: true,
          });
        }

        const now = Date.now();
        const user = await env.DB
          .prepare('SELECT * FROM admin_users WHERE email = ?')
          .bind(normalizedEmail)
          .first<AdminUserRow>();

        if (!user) {
          return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
        }

        if (user.locked_until > now) {
          return jsonResponse(
            { error: 'Muitas tentativas. Aguarde antes de tentar novamente.' },
            429,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const passwordValid = await verifyPasswordArgon2id(parsed.data.password, user.password_hash);
        if (!passwordValid) {
          const nextAttempts = user.failed_attempts + 1;
          const lockDuration = progressiveLockMs(nextAttempts);
          const lockedUntil = lockDuration > 0 ? now + lockDuration : 0;

          await env.DB
            .prepare('UPDATE admin_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?')
            .bind(nextAttempts, lockedUntil, now, user.id)
            .run();
          await recordAudit(env.DB, 'login_failed', user.id, ip);

          if (lockedUntil > now) {
            return jsonResponse(
              { error: 'Muitas tentativas. Aguarde antes de tentar novamente.' },
              429,
              request,
              env,
              { allowAdmin: true }
            );
          }
          return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
        }

        await env.DB
          .prepare('UPDATE admin_users SET failed_attempts = 0, locked_until = 0, updated_at = ? WHERE id = ?')
          .bind(now, user.id)
          .run();

        const { rawToken, csrfToken } = await createUserSession(env.DB, user.id);
        await recordAudit(env.DB, 'login_success', user.id, ip);

        const cookie = `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=3600`;
        return jsonResponse(
          {
            authenticated: true,
            email: user.email,
            csrfToken,
          },
          200,
          request,
          env,
          { allowAdmin: true, extraHeaders: { 'Set-Cookie': cookie } }
        );
      }

      // Admin Logout
      if (method === 'POST' && path === '/api/auth/logout') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;
        await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(auth.session.id).run();
        await recordAudit(env.DB, 'logout', auth.user.id, getClientIp(request));
        const clearCookie = `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
        return jsonResponse({ ok: true }, 200, request, env, {
          allowAdmin: true,
          extraHeaders: { 'Set-Cookie': clearCookie },
        });
      }

      // Change Password (Argon2id)
      if (method === 'POST' && path === '/api/admin/password') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = ChangePasswordSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse(
            { error: 'A nova senha deve ter mínimo 12 caracteres com letras, números e símbolos.' },
            400,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const currentOk = await verifyPasswordArgon2id(parsed.data.currentPassword, auth.user.password_hash);
        if (!currentOk) {
          return jsonResponse({ error: 'Senha atual incorreta.' }, 401, request, env, { allowAdmin: true });
        }

        const newHash = await hashPasswordArgon2id(parsed.data.newPassword);
        await env.DB
          .prepare('UPDATE admin_users SET password_hash = ?, updated_at = ? WHERE id = ?')
          .bind(newHash, Date.now(), auth.user.id)
          .run();

        await recordAudit(env.DB, 'password_changed', auth.user.id, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Admin Settings (CEP de origem saved in D1)
      if (method === 'GET' && path === '/api/admin/settings') {
        const auth = await getAuthenticatedSession(request, env);
        if (!auth) {
          return jsonResponse({ error: 'Não autorizado.' }, 401, request, env, { allowAdmin: true });
        }
        const cepOrigem = await getSetting(env.DB, 'cep_origem');
        return jsonResponse({ cepOrigem }, 200, request, env, { allowAdmin: true });
      }

      if (method === 'PUT' && path === '/api/admin/settings') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = SettingsSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'CEP de origem inválido.' }, 400, request, env, { allowAdmin: true });
        }

        await setSetting(env.DB, 'cep_origem', parsed.data.cepOrigem);
        await recordAudit(env.DB, 'settings_updated', 'cep_origem', getClientIp(request));
        return jsonResponse({ ok: true, cepOrigem: parsed.data.cepOrigem }, 200, request, env, {
          allowAdmin: true,
        });
      }

      // Admin Catalog
      if (method === 'GET' && path === '/api/admin/catalog') {
        const auth = await getAuthenticatedSession(request, env);
        if (!auth) {
          return jsonResponse({ error: 'Não autorizado.' }, 401, request, env, { allowAdmin: true });
        }
        const [categories, cepOrigem] = await Promise.all([
          loadProductsWithImages(env.DB, false),
          getSetting(env.DB, 'cep_origem'),
        ]);
        return jsonResponse(
          {
            categories,
            cepOrigem,
            originCepConfigured: /^\d{8}$/.test(cepOrigem),
          },
          200,
          request,
          env,
          { allowAdmin: true }
        );
      }

      // Create Category
      if (method === 'POST' && path === '/api/admin/categories') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = CategorySchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Dados da categoria inválidos.' }, 400, request, env, { allowAdmin: true });
        }

        const existingName = await env.DB
          .prepare('SELECT id FROM categories WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))')
          .bind(parsed.data.name)
          .first<{ id: string }>();
        if (existingName) {
          return jsonResponse({ error: 'Já existe uma categoria com este nome.' }, 409, request, env, {
            allowAdmin: true,
          });
        }

        const id = `cat-${randomHex(6)}`;
        const slug = `${slugify(parsed.data.name)}-${randomHex(2)}`;
        const now = Date.now();
        if (parsed.data.isFeatured) {
          await env.DB.prepare('UPDATE categories SET is_featured = 0, updated_at = ?').bind(now).run();
        }
        await env.DB
          .prepare(
            'INSERT INTO categories (id, name, slug, subtitle, sort_order, is_featured, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .bind(
            id,
            parsed.data.name,
            slug,
            parsed.data.subtitle,
            parsed.data.sortOrder,
            parsed.data.isFeatured ? 1 : 0,
            parsed.data.active ? 1 : 0,
            now,
            now
          )
          .run();

        await recordAudit(env.DB, 'category_created', id, getClientIp(request));
        return jsonResponse({ id }, 201, request, env, { allowAdmin: true });
      }

      // Reorder Categories (arrows up/down)
      if (method === 'POST' && path === '/api/admin/categories/reorder') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = CategoryReorderSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Ordem inválida.' }, 400, request, env, { allowAdmin: true });
        }

        const now = Date.now();
        for (let i = 0; i < parsed.data.orderedIds.length; i++) {
          await env.DB
            .prepare('UPDATE categories SET sort_order = ?, updated_at = ? WHERE id = ?')
            .bind(i + 1, now, parsed.data.orderedIds[i])
            .run();
        }

        await recordAudit(env.DB, 'categories_reordered', null, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Update Category (Edit name/subtitle, active visibility, order, or principal flag)
      if (method === 'PATCH' && path.startsWith('/api/admin/categories/')) {
        const catId = path.slice('/api/admin/categories/'.length).trim();
        if (!/^[a-zA-Z0-9_-]{4,64}$/.test(catId)) {
          return jsonResponse({ error: 'Categoria inválida.' }, 400, request, env, { allowAdmin: true });
        }
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = CategoryUpdateSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Não foi possível salvar a categoria.' }, 400, request, env, {
            allowAdmin: true,
          });
        }

        const currentCat = await env.DB
          .prepare('SELECT id FROM categories WHERE id = ?')
          .bind(catId)
          .first<{ id: string }>();
        if (!currentCat) {
          return jsonResponse({ error: 'Categoria não encontrada.' }, 404, request, env, { allowAdmin: true });
        }

        const now = Date.now();
        if (typeof parsed.data.name === 'string') {
          const dup = await env.DB
            .prepare('SELECT id FROM categories WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ?')
            .bind(parsed.data.name, catId)
            .first<{ id: string }>();
          if (dup) {
            return jsonResponse({ error: 'Já existe uma categoria com este nome.' }, 409, request, env, {
              allowAdmin: true,
            });
          }
          await env.DB
            .prepare('UPDATE categories SET name = ?, updated_at = ? WHERE id = ?')
            .bind(parsed.data.name, now, catId)
            .run();
        }
        if (typeof parsed.data.subtitle === 'string') {
          await env.DB
            .prepare('UPDATE categories SET subtitle = ?, updated_at = ? WHERE id = ?')
            .bind(parsed.data.subtitle, now, catId)
            .run();
        }
        if (typeof parsed.data.active === 'boolean') {
          await env.DB
            .prepare('UPDATE categories SET active = ?, updated_at = ? WHERE id = ?')
            .bind(parsed.data.active ? 1 : 0, now, catId)
            .run();
        }
        if (parsed.data.isFeatured === true) {
          await env.DB.prepare('UPDATE categories SET is_featured = 0, updated_at = ?').bind(now).run();
        }
        if (typeof parsed.data.isFeatured === 'boolean') {
          await env.DB
            .prepare('UPDATE categories SET is_featured = ?, updated_at = ? WHERE id = ?')
            .bind(parsed.data.isFeatured ? 1 : 0, now, catId)
            .run();
        }
        if (typeof parsed.data.sortOrder === 'number') {
          await env.DB
            .prepare('UPDATE categories SET sort_order = ?, updated_at = ? WHERE id = ?')
            .bind(parsed.data.sortOrder, now, catId)
            .run();
        }

        await recordAudit(env.DB, 'category_updated', catId, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Delete Category (transactional move of products to targetCategoryId, double confirmation)
      if (method === 'DELETE' && path.startsWith('/api/admin/categories/')) {
        const catId = path.slice('/api/admin/categories/'.length).trim();
        if (!/^[a-zA-Z0-9_-]{4,64}$/.test(catId)) {
          return jsonResponse({ error: 'Categoria inválida.' }, 400, request, env, { allowAdmin: true });
        }
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = CategoryDeleteSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Confirmação obrigatória.' }, 400, request, env, { allowAdmin: true });
        }

        const cat = await env.DB
          .prepare('SELECT id, name FROM categories WHERE id = ?')
          .bind(catId)
          .first<{ id: string; name: string }>();
        if (!cat) {
          return jsonResponse({ error: 'Categoria não encontrada.' }, 404, request, env, { allowAdmin: true });
        }

        if (cat.name.trim() !== parsed.data.confirmName.trim()) {
          return jsonResponse(
            { error: 'O nome digitado não corresponde ao nome da categoria.' },
            400,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const countRow = await env.DB
          .prepare('SELECT COUNT(*) as total FROM products WHERE category_id = ?')
          .bind(catId)
          .first<{ total: number }>();
        const productCount = countRow?.total || 0;

        if (productCount === 0) {
          await env.DB
            .prepare('DELETE FROM categories WHERE id = ? AND NOT EXISTS (SELECT 1 FROM products WHERE category_id = ?)')
            .bind(catId, catId)
            .run();
          await recordAudit(env.DB, 'category_deleted', catId, getClientIp(request));
          return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
        }

        const otherCountRow = await env.DB
          .prepare('SELECT COUNT(*) as total FROM categories WHERE id != ?')
          .bind(catId)
          .first<{ total: number }>();
        if ((otherCountRow?.total || 0) === 0) {
          return jsonResponse(
            { error: 'Crie outra categoria antes de excluir esta, para que os produtos tenham para onde ir.' },
            400,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const targetId = parsed.data.targetCategoryId;
        if (!targetId || targetId === catId) {
          return jsonResponse(
            { error: 'Selecione uma categoria de destino para mover os produtos.' },
            400,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const targetCat = await env.DB
          .prepare('SELECT id FROM categories WHERE id = ?')
          .bind(targetId)
          .first<{ id: string }>();
        if (!targetCat) {
          return jsonResponse({ error: 'Categoria de destino não encontrada.' }, 404, request, env, {
            allowAdmin: true,
          });
        }

        const [targetFeatRow, targetMaxOrderRow] = await Promise.all([
          env.DB
            .prepare('SELECT COUNT(*) as total FROM products WHERE category_id = ? AND is_featured = 1')
            .bind(targetId)
            .first<{ total: number }>(),
          env.DB
            .prepare('SELECT COALESCE(MAX(sort_order), 0) as max_order FROM products WHERE category_id = ?')
            .bind(targetId)
            .first<{ max_order: number }>(),
        ]);

        const now = Date.now();
        const offsetOrder = (targetMaxOrderRow?.max_order || 0) + 1;
        const batchStmts: D1PreparedStatement[] = [];

        if ((targetFeatRow?.total || 0) > 0) {
          batchStmts.push(
            env.DB
              .prepare('UPDATE products SET is_featured = 0, updated_at = ? WHERE category_id = ?')
              .bind(now, catId)
          );
        }

        batchStmts.push(
          env.DB
            .prepare(
              'UPDATE products SET category_id = ?, sort_order = sort_order + ?, updated_at = ? WHERE category_id = ?'
            )
            .bind(targetId, offsetOrder, now, catId),
          env.DB.prepare('DELETE FROM categories WHERE id = ?').bind(catId)
        );

        await env.DB.batch(batchStmts);
        await recordAudit(env.DB, 'category_deleted_moved_products', `${catId}->${targetId}`, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Create Product
      if (method === 'POST' && path === '/api/admin/products') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = ProductSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Dados do perfume inválidos.' }, 400, request, env, { allowAdmin: true });
        }

        const cat = await env.DB
          .prepare('SELECT id FROM categories WHERE id = ?')
          .bind(parsed.data.categoryId)
          .first<{ id: string }>();
        if (!cat) {
          return jsonResponse({ error: 'Categoria não encontrada.' }, 404, request, env, { allowAdmin: true });
        }

        const idempotencyKey = parsed.data.idempotencyKey?.trim();
        if (idempotencyKey) {
          const cached = await env.DB
            .prepare('SELECT response_json FROM idempotency_keys WHERE key = ?')
            .bind(idempotencyKey)
            .first<{ response_json: string }>();
          if (cached) {
            try {
              const payload = JSON.parse(cached.response_json) as Record<string, unknown>;
              return jsonResponse(payload, 201, request, env, { allowAdmin: true });
            } catch {
              // Fall through if cached JSON is malformed
            }
          }
        }

        const storedSizes = parsed.data.sizeType === 'none' ? [] : parsed.data.sizes;
        const contentHash = await computeProductContentHash({
          categoryId: parsed.data.categoryId,
          name: parsed.data.name,
          brand: parsed.data.brand,
          priceCents: parsed.data.priceCents,
          sizeType: parsed.data.sizeType,
          sizes: storedSizes,
          isUnique: parsed.data.isUnique,
          weightGrams: parsed.data.weightGrams,
          lengthCm: parsed.data.lengthCm,
          widthCm: parsed.data.widthCm,
          heightCm: parsed.data.heightCm,
          description: parsed.data.description,
          imageHashes: parsed.data.imageHashes || [],
        });

        const existingDup = await env.DB
          .prepare('SELECT id FROM products WHERE content_hash = ?')
          .bind(contentHash)
          .first<{ id: string }>();
        if (existingDup) {
          return jsonResponse(
            {
              error: 'Este produto já está cadastrado com as mesmas informações.',
              existingProductId: existingDup.id,
            },
            409,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const id = `prd-${randomHex(8)}`;
        const now = Date.now();
        if (parsed.data.isFeatured) {
          await env.DB
            .prepare('UPDATE products SET is_featured = 0, updated_at = ? WHERE category_id = ?')
            .bind(now, parsed.data.categoryId)
            .run();
        }
        try {
          await env.DB
            .prepare(
              `INSERT INTO products (
                id, category_id, name, brand, price_cents, size_type, sizes_json,
                is_unique, is_featured, weight_grams, length_cm, width_cm, height_cm, description,
                active, sort_order, content_hash, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              id,
              parsed.data.categoryId,
              parsed.data.name,
              parsed.data.brand,
              parsed.data.priceCents,
              parsed.data.sizeType,
              JSON.stringify(storedSizes),
              parsed.data.isUnique ? 1 : 0,
              parsed.data.isFeatured ? 1 : 0,
              parsed.data.weightGrams,
              parsed.data.lengthCm,
              parsed.data.widthCm,
              parsed.data.heightCm,
              parsed.data.description,
              parsed.data.active ? 1 : 0,
              parsed.data.sortOrder,
              contentHash,
              now,
              now
            )
            .run();
        } catch (insertErr) {
          const msg = insertErr instanceof Error ? insertErr.message : '';
          if (msg.includes('UNIQUE constraint failed')) {
            if (idempotencyKey) {
              const cached = await env.DB
                .prepare('SELECT response_json FROM idempotency_keys WHERE key = ?')
                .bind(idempotencyKey)
                .first<{ response_json: string }>();
              if (cached) {
                const payload = JSON.parse(cached.response_json) as Record<string, unknown>;
                return jsonResponse(payload, 201, request, env, { allowAdmin: true });
              }
            }
            const raceDup = await env.DB
              .prepare('SELECT id FROM products WHERE content_hash = ?')
              .bind(contentHash)
              .first<{ id: string }>();
            return jsonResponse(
              {
                error: 'Este produto já está cadastrado com as mesmas informações.',
                existingProductId: raceDup?.id,
              },
              409,
              request,
              env,
              { allowAdmin: true }
            );
          }
          throw insertErr;
        }

        const responsePayload = { id };
        if (idempotencyKey) {
          await env.DB
            .prepare(
              'INSERT OR IGNORE INTO idempotency_keys (key, product_id, response_json, created_at) VALUES (?, ?, ?, ?)'
            )
            .bind(idempotencyKey, id, JSON.stringify(responsePayload), now)
            .run();
        }

        await recordAudit(env.DB, 'product_created', id, getClientIp(request));
        return jsonResponse(responsePayload, 201, request, env, { allowAdmin: true });
      }

      // Update Product
      if (method === 'PUT' && path.startsWith('/api/admin/products/')) {
        const productId = path.slice('/api/admin/products/'.length).trim();
        if (!/^[a-zA-Z0-9_-]{4,64}$/.test(productId)) {
          return jsonResponse({ error: 'Produto inválido.' }, 400, request, env, { allowAdmin: true });
        }
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = ProductSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Dados inválidos.' }, 400, request, env, { allowAdmin: true });
        }

        const now = Date.now();
        const storedSizes = parsed.data.sizeType === 'none' ? [] : parsed.data.sizes;
        const contentHash = await computeProductContentHash({
          categoryId: parsed.data.categoryId,
          name: parsed.data.name,
          brand: parsed.data.brand,
          priceCents: parsed.data.priceCents,
          sizeType: parsed.data.sizeType,
          sizes: storedSizes,
          isUnique: parsed.data.isUnique,
          weightGrams: parsed.data.weightGrams,
          lengthCm: parsed.data.lengthCm,
          widthCm: parsed.data.widthCm,
          heightCm: parsed.data.heightCm,
          description: parsed.data.description,
          imageHashes: parsed.data.imageHashes || [],
        });

        const existingDup = await env.DB
          .prepare('SELECT id FROM products WHERE content_hash = ? AND id != ?')
          .bind(contentHash, productId)
          .first<{ id: string }>();
        if (existingDup) {
          return jsonResponse(
            {
              error: 'Este produto já está cadastrado com as mesmas informações.',
              existingProductId: existingDup.id,
            },
            409,
            request,
            env,
            { allowAdmin: true }
          );
        }

        if (parsed.data.isFeatured) {
          await env.DB
            .prepare('UPDATE products SET is_featured = 0, updated_at = ? WHERE category_id = ? AND id != ?')
            .bind(now, parsed.data.categoryId, productId)
            .run();
        }

        const res = await env.DB
          .prepare(
            `UPDATE products SET
              category_id = ?, name = ?, brand = ?, price_cents = ?, size_type = ?, sizes_json = ?,
              is_unique = ?, is_featured = ?, weight_grams = ?, length_cm = ?, width_cm = ?, height_cm = ?,
              description = ?, active = ?, sort_order = ?, content_hash = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            parsed.data.categoryId,
            parsed.data.name,
            parsed.data.brand,
            parsed.data.priceCents,
            parsed.data.sizeType,
            JSON.stringify(storedSizes),
            parsed.data.isUnique ? 1 : 0,
            parsed.data.isFeatured ? 1 : 0,
            parsed.data.weightGrams,
            parsed.data.lengthCm,
            parsed.data.widthCm,
            parsed.data.heightCm,
            parsed.data.description,
            parsed.data.active ? 1 : 0,
            parsed.data.sortOrder,
            contentHash,
            now,
            productId
          )
          .run();

        if (!res.meta.changes) {
          return jsonResponse({ error: 'Produto não encontrado.' }, 404, request, env, { allowAdmin: true });
        }

        await recordAudit(env.DB, 'product_updated', productId, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Toggle Product Active / Inactive
      if (method === 'PATCH' && path.startsWith('/api/admin/products/') && path.endsWith('/status')) {
        const productId = path.slice('/api/admin/products/'.length, -'/status'.length).trim();
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = ProductToggleSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Status inválido.' }, 400, request, env, { allowAdmin: true });
        }

        const res = await env.DB
          .prepare('UPDATE products SET active = ?, updated_at = ? WHERE id = ?')
          .bind(parsed.data.active ? 1 : 0, Date.now(), productId)
          .run();
        if (!res.meta.changes) {
          return jsonResponse({ error: 'Produto não encontrado.' }, 404, request, env, { allowAdmin: true });
        }

        await recordAudit(env.DB, 'product_toggled', productId, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Delete Product (double confirmation)
      if (method === 'DELETE' && path.startsWith('/api/admin/products/')) {
        const productId = path.slice('/api/admin/products/'.length).trim();
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = ProductDeleteSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Confirmação obrigatória.' }, 400, request, env, { allowAdmin: true });
        }

        const product = await env.DB
          .prepare('SELECT id, name FROM products WHERE id = ?')
          .bind(productId)
          .first<{ id: string; name: string }>();

        if (!product) {
          return jsonResponse({ error: 'Produto não encontrado.' }, 404, request, env, { allowAdmin: true });
        }
        if (product.name.trim() !== parsed.data.confirmName.trim()) {
          return jsonResponse(
            { error: 'O nome digitado não corresponde ao nome do perfume.' },
            400,
            request,
            env,
            { allowAdmin: true }
          );
        }

        await env.DB.prepare('DELETE FROM product_images WHERE product_id = ?').bind(productId).run();
        await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(productId).run();
        await recordAudit(env.DB, 'product_deleted', productId, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Upload WebP Image (rate limited, magic bytes + sanitized -> D1 BLOB)
      if (method === 'POST' && path.startsWith('/api/admin/products/') && path.endsWith('/images')) {
        const productId = path.slice('/api/admin/products/'.length, -'/images'.length).trim();
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const ip = getClientIp(request);
        const uploadAllowed = await checkRateLimit(env.DB, `upload:${ip}`, 20, 60_000);
        if (!uploadAllowed) {
          return jsonResponse({ error: 'Limite de envios atingido. Aguarde um minuto.' }, 429, request, env, {
            allowAdmin: true,
          });
        }

        const product = await env.DB
          .prepare('SELECT id FROM products WHERE id = ?')
          .bind(productId)
          .first<{ id: string }>();
        if (!product) {
          return jsonResponse({ error: 'Produto não encontrado.' }, 404, request, env, { allowAdmin: true });
        }

        const contentType = request.headers.get('Content-Type') || '';
        let rawBytes: Uint8Array;
        if (contentType.includes('multipart/form-data')) {
          const form = await request.formData();
          const file = form.get('image');
          if (!(file instanceof File)) {
            return jsonResponse({ error: 'Arquivo de imagem ausente.' }, 400, request, env, { allowAdmin: true });
          }
          rawBytes = new Uint8Array(await file.arrayBuffer());
        } else {
          rawBytes = new Uint8Array(await request.arrayBuffer());
        }

        let sanitized;
        try {
          sanitized = validateAndSanitizeWebp(rawBytes);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'UNKNOWN_WEBP_ERROR';
          console.error('image_upload_invalid', { productId, reason, byteLength: rawBytes.byteLength });
          return jsonResponse(
            { error: 'Não foi possível salvar a foto. Tente outra imagem ou reduza o arquivo.' },
            400,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const existingCount = await env.DB
          .prepare('SELECT COUNT(*) as total FROM product_images WHERE product_id = ?')
          .bind(productId)
          .first<{ total: number }>();

        if ((existingCount?.total || 0) >= 5) {
          return jsonResponse({ error: 'Máximo de 5 fotos por perfume.' }, 400, request, env, { allowAdmin: true });
        }

        const imageId = `img-${randomHex(8)}`;
        await env.DB
          .prepare(
            'INSERT INTO product_images (id, product_id, image_blob, mime_type, byte_size, width, height, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .bind(
            imageId,
            productId,
            sanitized.bytes,
            'image/webp',
            sanitized.bytes.byteLength,
            sanitized.width,
            sanitized.height,
            existingCount?.total || 0,
            Date.now()
          )
          .run();

        await recordAudit(env.DB, 'image_uploaded', imageId, ip);
        return jsonResponse(
          {
            id: imageId,
            url: `/api/images/${imageId}`,
            byteSize: sanitized.bytes.byteLength,
            width: sanitized.width,
            height: sanitized.height,
          },
          201,
          request,
          env,
          { allowAdmin: true }
        );
      }

      // Delete Image
      if (method === 'DELETE' && path.startsWith('/api/admin/images/')) {
        const imageId = path.slice('/api/admin/images/'.length).trim();
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        await env.DB.prepare('DELETE FROM product_images WHERE id = ?').bind(imageId).run();
        await recordAudit(env.DB, 'image_deleted', imageId, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      return jsonResponse({ error: 'Rota não encontrada.' }, 404, request, env, {
        allowCatalog: !isAdminOrAuth,
        allowAdmin: isAdminOrAuth,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : 'Unknown error';
      console.error('worker_unhandled_error', { path, method, error: errMsg });
      return jsonResponse({ error: 'Não foi possível criar a conta agora. Tente novamente em instantes.' }, 500, request, env, {
        allowCatalog: !isAdminOrAuth,
        allowAdmin: isAdminOrAuth,
      });
    }
  },
};
