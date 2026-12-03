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
  CategorySchema,
  ChangePasswordSchema,
  LoginSchema,
  ProductDeleteSchema,
  ProductSchema,
  ProductToggleSchema,
  ShippingQuoteSchema,
} from './validation';
import { validateAndSanitizeWebp } from './webp';

const SESSION_COOKIE = 'kissia_session';
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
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
    'Referrer-Policy': 'strict-origin-when-cross-origin',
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

async function verifyTurnstile(env: Env, token: string | undefined, ip: string): Promise<boolean> {
  if (!env.TURNSTILE_SECRET_KEY) {
    return true;
  }
  if (!token) return false;
  const form = new URLSearchParams();
  form.set('secret', env.TURNSTILE_SECRET_KEY);
  form.set('response', token);
  form.set('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) return false;
  const body = (await res.json()) as { success?: boolean };
  return Boolean(body.success);
}

async function getAuthenticatedSession(
  request: Request,
  env: Env
): Promise<{ session: SessionRow; user: AdminUserRow } | null> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken || rawToken.length < 32) return null;

  const tokenHash = await sha256Hex(rawToken);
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
    return jsonResponse({ error: 'Token CSRF inválido.' }, 403, request, env, { allowAdmin: true });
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

async function loadProductsWithImages(db: D1Database, onlyActive: boolean) {
  const catQuery = onlyActive
    ? 'SELECT * FROM categories WHERE active = 1 ORDER BY sort_order ASC, name ASC'
    : 'SELECT * FROM categories ORDER BY sort_order ASC, name ASC';
  const prodQuery = onlyActive
    ? 'SELECT * FROM products WHERE active = 1 ORDER BY sort_order ASC, created_at DESC'
    : 'SELECT * FROM products ORDER BY sort_order ASC, created_at DESC';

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
    const item = {
      id: p.id,
      categoryId: p.category_id,
      name: p.name,
      brand: p.brand,
      priceCents: p.price_cents,
      sizes,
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
    active: Boolean(c.active),
    products: productsByCategory.get(c.id) || [],
  }));

  return categories;
}

async function parseJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 64 * 1024) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return JSON.parse(text);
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
      // Health check
      if (method === 'GET' && path === '/api/health') {
        return jsonResponse({ ok: true }, 200, request, env, { allowCatalog: true, allowAdmin: true });
      }

      // Public Image BLOB delivery from D1
      if (method === 'GET' && path.startsWith('/api/images/')) {
        const imageId = path.slice('/api/images/'.length).trim();
        if (!/^[a-zA-Z0-9_-]{6,64}$/.test(imageId)) {
          return new Response('Not found', { status: 404, headers: baseSecurityHeaders(false) });
        }
        const row = await env.DB
          .prepare('SELECT image_blob, mime_type FROM product_images WHERE id = ?')
          .bind(imageId)
          .first<{ image_blob: ArrayBuffer | Uint8Array | number[]; mime_type: string }>();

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

      // Public Catalog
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

        const quote = await calculateCorreiosShipping(env, parsed.data.cepDestino, productItems);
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
          if (!sizes.includes(item.size)) {
            return jsonResponse({ error: 'Tamanho selecionado inválido.' }, 400, request, env, {
              allowCatalog: true,
            });
          }

          const subtotalCents = product.price_cents * item.qty;
          itemsSubtotalCents += subtotalCents;
          verifiedItems.push({
            productId: product.id,
            name: product.name,
            brand: product.brand,
            size: item.size,
            qty: item.qty,
            unitPriceCents: product.price_cents,
            subtotalCents,
          });
          shippingProducts.push({ product, qty: item.qty });
        }

        let shipping: Awaited<ReturnType<typeof calculateCorreiosShipping>> | null = null;
        let selectedShipping: { code: string; serviceName: string; priceCents: number; deliveryDays: number | null } | null =
          null;

        if (parsed.data.cepDestino) {
          shipping = await calculateCorreiosShipping(env, parsed.data.cepDestino, shippingProducts);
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

      // Auth config (public site key only)
      if (method === 'GET' && path === '/api/auth/config') {
        return jsonResponse(
          {
            turnstileSiteKey: env.TURNSTILE_SITE_KEY || null,
            turnstileEnabled: Boolean(env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY),
            originCepConfigured: Boolean(env.CEP_ORIGEM && /^\d{8}$/.test(env.CEP_ORIGEM.replace(/\D/g, ''))),
          },
          200,
          request,
          env,
          { allowAdmin: true }
        );
      }

      // Auth Session Check
      if (method === 'GET' && path === '/api/auth/me') {
        const auth = await getAuthenticatedSession(request, env);
        if (!auth) {
          return jsonResponse({ authenticated: false }, 401, request, env, { allowAdmin: true });
        }
        return jsonResponse(
          {
            authenticated: true,
            email: auth.user.email,
            mustChangePassword: Boolean(auth.user.must_change_password),
            csrfToken: auth.session.csrf_token,
          },
          200,
          request,
          env,
          { allowAdmin: true }
        );
      }

      // Admin Login
      if (method === 'POST' && path === '/api/auth/login') {
        const ip = getClientIp(request);
        const ipAllowed = await checkRateLimit(env.DB, `login_ip:${ip}`, 10, 60_000);
        if (!ipAllowed) {
          return jsonResponse({ error: 'Muitas tentativas. Aguarde alguns minutos.' }, 429, request, env, {
            allowAdmin: true,
          });
        }

        const raw = await parseJsonBody(request);
        const parsed = LoginSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'Credenciais inválidas.' }, 400, request, env, { allowAdmin: true });
        }

        const normalizedEmail = parsed.data.email.toLowerCase();
        const configuredEmail = (env.ADMIN_EMAIL || '').trim().toLowerCase();
        const hasTurnstileKeys = Boolean(
          (env.TURNSTILE_SECRET_KEY || '').trim() && (env.TURNSTILE_SITE_KEY || '').trim()
        );

        if (!configuredEmail || !hasTurnstileKeys) {
          return jsonResponse({ error: 'Autenticação indisponível no momento.' }, 503, request, env, {
            allowAdmin: true,
          });
        }

        const turnstileOk = await verifyTurnstile(env, parsed.data.turnstileToken, ip);
        if (!turnstileOk) {
          return jsonResponse({ error: 'Verificação de segurança falhou.' }, 403, request, env, { allowAdmin: true });
        }

        const now = Date.now();
        let user = await env.DB
          .prepare('SELECT * FROM admin_users WHERE email = ?')
          .bind(normalizedEmail)
          .first<AdminUserRow>();

        // First-time bootstrap from Cloudflare secrets without ever storing plaintext
        if (!user) {
          const initialSecret = env.ADMIN_SENHA_INICIAL || '';
          if (!initialSecret) {
            return jsonResponse({ error: 'Autenticação indisponível no momento.' }, 503, request, env, {
              allowAdmin: true,
            });
          }
          if (normalizedEmail !== configuredEmail) {
            return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
          }
          const matchesInitial = await constantTimeEqual(parsed.data.password, initialSecret);
          if (!matchesInitial) {
            await checkRateLimit(env.DB, `login_fail:${normalizedEmail}`, 5, 15 * 60_000);
            return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
          }

          const initialHash = await hashPasswordArgon2id(initialSecret);
          const newUserId = `adm-${randomHex(8)}`;
          await env.DB
            .prepare(
              'INSERT INTO admin_users (id, email, password_hash, must_change_password, failed_attempts, locked_until, created_at, updated_at) VALUES (?, ?, ?, 1, 0, 0, ?, ?)'
            )
            .bind(newUserId, normalizedEmail, initialHash, now, now)
            .run();

          user = await env.DB
            .prepare('SELECT * FROM admin_users WHERE id = ?')
            .bind(newUserId)
            .first<AdminUserRow>();
        }

        if (!user) {
          return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
        }

        if (user.locked_until > now) {
          return jsonResponse(
            { error: 'Conta temporariamente bloqueada após falhas repetidas. Tente mais tarde.' },
            429,
            request,
            env,
            { allowAdmin: true }
          );
        }

        const passwordValid = await verifyPasswordArgon2id(parsed.data.password, user.password_hash);
        if (!passwordValid) {
          const attempts = user.failed_attempts + 1;
          const lockedUntil = attempts >= 5 ? now + 15 * 60_000 : 0;
          await env.DB
            .prepare('UPDATE admin_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?')
            .bind(attempts >= 5 ? 0 : attempts, lockedUntil, now, user.id)
            .run();
          await recordAudit(env.DB, 'login_failed', user.id, ip);
          return jsonResponse({ error: 'E-mail ou senha inválidos.' }, 401, request, env, { allowAdmin: true });
        }

        await env.DB
          .prepare('UPDATE admin_users SET failed_attempts = 0, locked_until = 0, updated_at = ? WHERE id = ?')
          .bind(now, user.id)
          .run();

        // Purge expired sessions
        await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();

        const rawSessionToken = randomHex(32);
        const tokenHash = await sha256Hex(rawSessionToken);
        const csrfToken = randomHex(24);
        const sessionId = `ses-${randomHex(8)}`;
        await env.DB
          .prepare(
            'INSERT INTO sessions (id, token_hash, csrf_token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .bind(sessionId, tokenHash, csrfToken, user.id, now + SESSION_TTL_MS, now)
          .run();

        await recordAudit(env.DB, 'login_success', user.id, ip);

        const cookie = `${SESSION_COOKIE}=${encodeURIComponent(rawSessionToken)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=3600`;
        return jsonResponse(
          {
            authenticated: true,
            email: user.email,
            mustChangePassword: Boolean(user.must_change_password),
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

      // Change Definitive Password (Argon2id)
      if (method === 'POST' && path === '/api/admin/password') {
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

        const raw = await parseJsonBody(request);
        const parsed = ChangePasswordSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResponse({ error: 'A nova senha deve ter no mínimo 10 caracteres.' }, 400, request, env, {
            allowAdmin: true,
          });
        }

        const currentOk = await verifyPasswordArgon2id(parsed.data.currentPassword, auth.user.password_hash);
        if (!currentOk) {
          return jsonResponse({ error: 'Senha atual incorreta.' }, 401, request, env, { allowAdmin: true });
        }

        const newHash = await hashPasswordArgon2id(parsed.data.newPassword);
        await env.DB
          .prepare('UPDATE admin_users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?')
          .bind(newHash, Date.now(), auth.user.id)
          .run();

        await recordAudit(env.DB, 'password_changed', auth.user.id, getClientIp(request));
        return jsonResponse({ ok: true }, 200, request, env, { allowAdmin: true });
      }

      // Admin Overview / Categories + Products
      if (method === 'GET' && path === '/api/admin/catalog') {
        const auth = await getAuthenticatedSession(request, env);
        if (!auth) {
          return jsonResponse({ error: 'Não autorizado.' }, 401, request, env, { allowAdmin: true });
        }
        const categories = await loadProductsWithImages(env.DB, false);
        return jsonResponse(
          {
            categories,
            originCepConfigured: Boolean(env.CEP_ORIGEM && /^\d{8}$/.test(env.CEP_ORIGEM.replace(/\D/g, ''))),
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

        const id = `cat-${randomHex(6)}`;
        const slug = `${slugify(parsed.data.name)}-${randomHex(2)}`;
        const now = Date.now();
        await env.DB
          .prepare(
            'INSERT INTO categories (id, name, slug, subtitle, sort_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .bind(
            id,
            parsed.data.name,
            slug,
            parsed.data.subtitle,
            parsed.data.sortOrder,
            parsed.data.active ? 1 : 0,
            now,
            now
          )
          .run();

        await recordAudit(env.DB, 'category_created', id, getClientIp(request));
        return jsonResponse({ id }, 201, request, env, { allowAdmin: true });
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

        const id = `prd-${randomHex(8)}`;
        const now = Date.now();
        await env.DB
          .prepare(
            `INSERT INTO products (
              id, category_id, name, brand, price_cents, sizes_json,
              weight_grams, length_cm, width_cm, height_cm, description,
              active, sort_order, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            parsed.data.categoryId,
            parsed.data.name,
            parsed.data.brand,
            parsed.data.priceCents,
            JSON.stringify(parsed.data.sizes),
            parsed.data.weightGrams,
            parsed.data.lengthCm,
            parsed.data.widthCm,
            parsed.data.heightCm,
            parsed.data.description,
            parsed.data.active ? 1 : 0,
            parsed.data.sortOrder,
            now,
            now
          )
          .run();

        await recordAudit(env.DB, 'product_created', id, getClientIp(request));
        return jsonResponse({ id }, 201, request, env, { allowAdmin: true });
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

        const res = await env.DB
          .prepare(
            `UPDATE products SET
              category_id = ?, name = ?, brand = ?, price_cents = ?, sizes_json = ?,
              weight_grams = ?, length_cm = ?, width_cm = ?, height_cm = ?, description = ?,
              active = ?, sort_order = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            parsed.data.categoryId,
            parsed.data.name,
            parsed.data.brand,
            parsed.data.priceCents,
            JSON.stringify(parsed.data.sizes),
            parsed.data.weightGrams,
            parsed.data.lengthCm,
            parsed.data.widthCm,
            parsed.data.heightCm,
            parsed.data.description,
            parsed.data.active ? 1 : 0,
            parsed.data.sortOrder,
            Date.now(),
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

      // Delete Product (requires double confirmation: confirmName === exact product name)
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

      // Upload WebP Image (binary body or multipart -> magic-byte validated + sanitized -> D1 BLOB)
      if (method === 'POST' && path.startsWith('/api/admin/products/') && path.endsWith('/images')) {
        const productId = path.slice('/api/admin/products/'.length, -'/images'.length).trim();
        const auth = await requireAdminWrite(request, env);
        if (auth instanceof Response) return auth;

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
        } catch {
          return jsonResponse(
            { error: 'Imagem inválida. Envie um arquivo WebP válido de até 800 KB.' },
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

        await recordAudit(env.DB, 'image_uploaded', imageId, getClientIp(request));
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
    } catch {
      return jsonResponse({ error: 'Erro ao processar solicitação.' }, 500, request, env, {
        allowCatalog: !isAdminOrAuth,
        allowAdmin: isAdminOrAuth,
      });
    }
  },
};
