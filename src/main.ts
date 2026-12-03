import '@fontsource/cormorant-garamond/600.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import gsap from 'gsap';
import Lenis from 'lenis';
import './styles.css';
import { convertFileToFixedWebp, type ConvertedWebpResult } from './webpConverter';

interface ProductImage {
  id: string;
  url: string;
  byteSize: number;
  width: number;
  height: number;
}

interface AdminProduct {
  id: string;
  categoryId: string;
  name: string;
  brand: string;
  priceCents: number;
  sizes: string[];
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  description: string;
  active: boolean;
  images: ProductImage[];
}

interface AdminCategory {
  id: string;
  name: string;
  slug: string;
  subtitle: string;
  sortOrder: number;
  active: boolean;
  products: AdminProduct[];
}

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: { sitekey: string; callback: (token: string) => void }) => string;
      reset: () => void;
    };
  }
}

let csrfToken = '';
let turnstileToken = '';
let adminCategories: AdminCategory[] = [];
let pendingWebpImages: ConvertedWebpResult[] = [];
let editingExistingImages: ProductImage[] = [];
let deleteTarget: { id: string; name: string } | null = null;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatBRL(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function parsePriceToCents(raw: string): number {
  const clean = raw.replace(/[^\d,.]/g, '').replace('.', '').replace(',', '.');
  const val = Number.parseFloat(clean);
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.round(val * 100);
}

function showBanner(msg: string): void {
  const banner = document.getElementById('status-banner');
  if (!banner) return;
  banner.textContent = msg;
  banner.hidden = false;
  window.setTimeout(() => {
    banner.hidden = true;
  }, 5000);
}

async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || {});
  if (init.method && init.method !== 'GET' && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken);
  }
  return fetch(url, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
}

function switchView(viewName: string): void {
  document.querySelectorAll<HTMLElement>('.admin-view').forEach((v) => {
    v.hidden = v.id !== `view-${viewName}`;
  });
  document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === viewName);
  });
  const sidebar = document.getElementById('admin-sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  sidebar?.classList.remove('is-open');
  if (overlay) overlay.hidden = true;
}

function loadTurnstileScript(siteKey: string): void {
  const container = document.getElementById('turnstile-container');
  if (!container) return;

  const mount = () => {
    if (!window.turnstile) return;
    window.turnstile.render(container, {
      sitekey: siteKey,
      callback: (token: string) => {
        turnstileToken = token;
      },
    });
  };

  if (window.turnstile) {
    mount();
    return;
  }

  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.defer = true;
  script.onload = mount;
  document.head.appendChild(script);
}

function renderPhotoPreviews(): void {
  const grid = document.getElementById('photo-preview-grid');
  if (!grid) return;

  const existingHtml = editingExistingImages
    .map(
      (img) => `
      <div class="photo-preview-item">
        <img src="${escapeHtml(img.url)}" alt="Foto salva WebP" />
        <span class="photo-meta">${Math.round(img.byteSize / 1024)} KB · ${img.width}×${img.height}</span>
        <button type="button" class="btn-outline btn-compact" data-del-img="${escapeHtml(img.id)}">Remover</button>
      </div>
    `
    )
    .join('');

  const pendingHtml = pendingWebpImages
    .map(
      (img, idx) => `
      <div class="photo-preview-item">
        <img src="${escapeHtml(img.previewUrl)}" alt="Nova foto WebP" />
        <span class="photo-meta">${Math.round(img.byteSize / 1024)} KB · ${img.width}×${img.height} (${img.ratioLabel})</span>
        <button type="button" class="btn-outline btn-compact" data-drop-pending="${idx}">Tirar</button>
      </div>
    `
    )
    .join('');

  grid.innerHTML = existingHtml + pendingHtml;

  grid.querySelectorAll<HTMLButtonElement>('[data-drop-pending]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.dropPending);
      pendingWebpImages.splice(idx, 1);
      renderPhotoPreviews();
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('[data-del-img]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const imgId = btn.dataset.delImg;
      if (!imgId) return;
      const res = await apiFetch(`/api/admin/images/${imgId}`, { method: 'DELETE' });
      if (res.ok) {
        editingExistingImages = editingExistingImages.filter((i) => i.id !== imgId);
        renderPhotoPreviews();
        await loadAdminCatalog();
      }
    });
  });
}

function resetProductForm(): void {
  (document.getElementById('prod-id') as HTMLInputElement).value = '';
  (document.getElementById('prod-name') as HTMLInputElement).value = '';
  (document.getElementById('prod-brand') as HTMLInputElement).value = '';
  (document.getElementById('prod-price') as HTMLInputElement).value = '';
  (document.getElementById('prod-sizes') as HTMLInputElement).value = '50ml, 100ml';
  (document.getElementById('prod-weight') as HTMLInputElement).value = '450';
  (document.getElementById('prod-length') as HTMLInputElement).value = '18';
  (document.getElementById('prod-width') as HTMLInputElement).value = '14';
  (document.getElementById('prod-height') as HTMLInputElement).value = '10';
  (document.getElementById('prod-active') as HTMLSelectElement).value = 'true';
  (document.getElementById('prod-description') as HTMLTextAreaElement).value = '';
  (document.getElementById('prod-photo-input') as HTMLInputElement).value = '';
  document.getElementById('product-form-title')!.textContent = 'Cadastrar Novo Perfume';
  document.getElementById('photo-conversion-info')!.textContent = '';
  document.getElementById('product-form-error')!.hidden = true;
  pendingWebpImages = [];
  editingExistingImages = [];
  renderPhotoPreviews();
}

function startEditProduct(p: AdminProduct): void {
  resetProductForm();
  (document.getElementById('prod-id') as HTMLInputElement).value = p.id;
  (document.getElementById('prod-name') as HTMLInputElement).value = p.name;
  (document.getElementById('prod-brand') as HTMLInputElement).value = p.brand;
  (document.getElementById('prod-category') as HTMLSelectElement).value = p.categoryId;
  (document.getElementById('prod-price') as HTMLInputElement).value = (p.priceCents / 100).toFixed(2).replace('.', ',');
  (document.getElementById('prod-sizes') as HTMLInputElement).value = p.sizes.join(', ');
  (document.getElementById('prod-weight') as HTMLInputElement).value = String(p.weightGrams);
  (document.getElementById('prod-length') as HTMLInputElement).value = String(p.lengthCm);
  (document.getElementById('prod-width') as HTMLInputElement).value = String(p.widthCm);
  (document.getElementById('prod-height') as HTMLInputElement).value = String(p.heightCm);
  (document.getElementById('prod-active') as HTMLSelectElement).value = p.active ? 'true' : 'false';
  (document.getElementById('prod-description') as HTMLTextAreaElement).value = p.description;
  document.getElementById('product-form-title')!.textContent = `Editar: ${p.name}`;
  editingExistingImages = [...p.images];
  renderPhotoPreviews();
  switchView('product-form');
}

function renderAdminCatalog(originConfigured: boolean): void {
  const listEl = document.getElementById('admin-categories-list');
  const catSelect = document.getElementById('prod-category') as HTMLSelectElement | null;
  const catCards = document.getElementById('categories-table-wrap');
  const shipStatus = document.getElementById('shipping-status-card');

  if (shipStatus) {
    shipStatus.innerHTML = `
      <h3 style="margin-top:0;">Status dos Correios</h3>
      <p style="margin:0;">
        CEP de origem (variável secreta <code>CEP_ORIGEM</code>):
        <strong>${originConfigured ? 'Configurado no Cloudflare' : 'Pendente de configuração pelo dono'}</strong>
      </p>
    `;
  }

  if (catSelect) {
    catSelect.innerHTML = adminCategories
      .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
      .join('');
  }

  if (catCards) {
    catCards.innerHTML = adminCategories
      .map(
        (c) => `
        <div class="panel-box">
          <strong>${escapeHtml(c.name)}</strong>
          <p style="margin:4px 0 0;color:var(--black-soft);">${escapeHtml(c.subtitle || 'Sem subtítulo')} · ${c.products.length} peça(s)</p>
        </div>
      `
      )
      .join('');
  }

  if (!listEl) return;

  listEl.innerHTML = adminCategories
    .map(
      (cat) => `
      <div class="admin-category-block">
        <h3>${escapeHtml(cat.name)}</h3>
        ${
          cat.products.length === 0
            ? '<p style="text-align:center;color:var(--black-soft);">Nenhuma peça cadastrada nesta categoria.</p>'
            : `<div class="admin-products-grid">
                ${cat.products
                  .map(
                    (p) => `
                  <article class="admin-product-card">
                    <div class="admin-product-top">
                      <img src="${escapeHtml(p.images[0]?.url || '/logo-kissia-sm.webp')}" alt="${escapeHtml(p.name)}" class="admin-product-thumb" />
                      <div class="admin-product-info">
                        <h4>${escapeHtml(p.name)}</h4>
                        <p>${escapeHtml(p.brand)} · ${escapeHtml(formatBRL(p.priceCents))}</p>
                        <p>Tamanhos: ${escapeHtml(p.sizes.join(', '))}</p>
                        <p>Peso: ${p.weightGrams}g (${p.lengthCm}×${p.widthCm}×${p.heightCm} cm)</p>
                        <span class="status-pill ${p.active ? '' : 'is-inactive'}">
                          ${p.active ? 'Ativo' : 'Inativo'}
                        </span>
                      </div>
                    </div>
                    <div class="admin-card-actions">
                      <button type="button" class="btn-outline btn-compact" data-edit-prod="${escapeHtml(p.id)}">Editar</button>
                      <button type="button" class="btn-outline btn-compact" data-toggle-prod="${escapeHtml(p.id)}" data-next-active="${p.active ? 'false' : 'true'}">
                        ${p.active ? 'Desativar' : 'Ativar'}
                      </button>
                      <button type="button" class="btn-outline btn-compact" data-delete-prod="${escapeHtml(p.id)}" data-prod-name="${escapeHtml(p.name)}">
                        Apagar
                      </button>
                    </div>
                  </article>
                `
                  )
                  .join('')}
              </div>`
        }
      </div>
    `
    )
    .join('');

  const allProducts = adminCategories.flatMap((c) => c.products);

  listEl.querySelectorAll<HTMLButtonElement>('[data-edit-prod]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prod = allProducts.find((p) => p.id === btn.dataset.editProd);
      if (prod) startEditProduct(prod);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('[data-toggle-prod]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.toggleProd;
      const nextActive = btn.dataset.nextActive === 'true';
      const res = await apiFetch(`/api/admin/products/${id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: nextActive }),
      });
      if (res.ok) {
        showBanner(nextActive ? 'Peça ativada no catálogo.' : 'Peça desativada sem apagar.');
        await loadAdminCatalog();
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('[data-delete-prod]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.deleteProd || '';
      const name = btn.dataset.prodName || '';
      deleteTarget = { id, name };
      document.getElementById('delete-modal-desc')!.textContent =
        `Esta ação remove permanentemente "${name}" e suas fotos do banco D1.`;
      (document.getElementById('delete-confirm-input') as HTMLInputElement).value = '';
      document.getElementById('delete-modal-error')!.hidden = true;
      document.getElementById('delete-modal')!.hidden = false;
    });
  });
}

async function loadAdminCatalog(): Promise<void> {
  const res = await apiFetch('/api/admin/catalog');
  if (!res.ok) return;
  const data = (await res.json()) as { categories: AdminCategory[]; originCepConfigured: boolean };
  adminCategories = data.categories || [];
  renderAdminCatalog(Boolean(data.originCepConfigured));
}

function enterDashboard(email: string, mustChangePwd: boolean): void {
  document.getElementById('login-screen')!.hidden = true;
  document.getElementById('dashboard-shell')!.hidden = false;
  document.getElementById('admin-email-badge')!.textContent = email;
  if (mustChangePwd) {
    showBanner('Você entrou com a senha inicial. Defina sua senha definitiva em "Senha e Frete".');
  }
  void loadAdminCatalog();
}

function initDashboardEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view;
      if (view === 'product-form') resetProductForm();
      if (view) switchView(view);
    });
  });

  document.getElementById('go-new-product-btn')?.addEventListener('click', () => {
    resetProductForm();
    switchView('product-form');
  });

  document.getElementById('cancel-product-btn')?.addEventListener('click', () => {
    resetProductForm();
    switchView('catalog');
  });

  const sidebar = document.getElementById('admin-sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  document.getElementById('sidebar-toggle-btn')?.addEventListener('click', () => {
    sidebar?.classList.add('is-open');
    if (overlay) overlay.hidden = false;
  });
  overlay?.addEventListener('click', () => {
    sidebar?.classList.remove('is-open');
    overlay.hidden = true;
  });

  const handleLogout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    csrfToken = '';
    document.getElementById('dashboard-shell')!.hidden = true;
    document.getElementById('login-screen')!.hidden = false;
  };
  document.getElementById('logout-btn')?.addEventListener('click', handleLogout);
  document.getElementById('mobile-logout-btn')?.addEventListener('click', handleLogout);

  // Convert JPG/PNG/WebP/HEIC -> WebP 3:4 <= 800 KB in browser
  document.getElementById('prod-photo-input')?.addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    if (files.length === 0) return;

    const infoEl = document.getElementById('photo-conversion-info')!;
    infoEl.textContent = 'Convertendo para WebP (proporção 3:4, removendo EXIF)...';

    try {
      for (const file of files) {
        if (editingExistingImages.length + pendingWebpImages.length >= 5) {
          infoEl.textContent = 'Máximo de 5 fotos por peça.';
          break;
        }
        const converted = await convertFileToFixedWebp(file);
        pendingWebpImages.push(converted);
        infoEl.textContent = `Pronto: ${Math.round(converted.byteSize / 1024)} KB · ${converted.width}×${converted.height} (${converted.ratioLabel}) em WebP sem EXIF.`;
      }
      renderPhotoPreviews();
    } catch (err) {
      infoEl.textContent = err instanceof Error ? err.message : 'Erro ao converter imagem.';
    }
  });

  // Save product + upload WebP binaries to D1 BLOB
  document.getElementById('product-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('product-form-error')!;
    errEl.hidden = true;

    const id = (document.getElementById('prod-id') as HTMLInputElement).value.trim();
    const priceCents = parsePriceToCents((document.getElementById('prod-price') as HTMLInputElement).value);
    const sizes = (document.getElementById('prod-sizes') as HTMLInputElement).value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (priceCents < 100 || sizes.length === 0) {
      errEl.textContent = 'Informe um preço válido e pelo menos um tamanho.';
      errEl.hidden = false;
      return;
    }

    const payload = {
      categoryId: (document.getElementById('prod-category') as HTMLSelectElement).value,
      name: (document.getElementById('prod-name') as HTMLInputElement).value.trim(),
      brand: (document.getElementById('prod-brand') as HTMLInputElement).value.trim(),
      priceCents,
      sizes,
      weightGrams: Number((document.getElementById('prod-weight') as HTMLInputElement).value),
      lengthCm: Number((document.getElementById('prod-length') as HTMLInputElement).value),
      widthCm: Number((document.getElementById('prod-width') as HTMLInputElement).value),
      heightCm: Number((document.getElementById('prod-height') as HTMLInputElement).value),
      description: (document.getElementById('prod-description') as HTMLTextAreaElement).value.trim(),
      active: (document.getElementById('prod-active') as HTMLSelectElement).value === 'true',
      sortOrder: 0,
    };

    const res = await apiFetch(id ? `/api/admin/products/${id}` : '/api/admin/products', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'Erro ao salvar peça.';
      errEl.hidden = false;
      return;
    }

    const savedId = id || ((await res.json()) as { id: string }).id;

    for (const img of pendingWebpImages) {
      const uploadRes = await apiFetch(`/api/admin/products/${savedId}/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/webp' },
        body: img.blob,
      });
      if (!uploadRes.ok) {
        const upErr = (await uploadRes.json().catch(() => ({}))) as { error?: string };
        errEl.textContent = upErr.error || 'Peça salva, mas houve erro ao enviar uma foto.';
        errEl.hidden = false;
        return;
      }
    }

    pendingWebpImages = [];
    await loadAdminCatalog();
    switchView('catalog');
    showBanner('Peça salva com sucesso no banco D1.');
  });

  // Create category
  document.getElementById('category-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nameInput = document.getElementById('cat-name') as HTMLInputElement;
    const subInput = document.getElementById('cat-subtitle') as HTMLInputElement;
    const res = await apiFetch('/api/admin/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: nameInput.value.trim(),
        subtitle: subInput.value.trim(),
        sortOrder: adminCategories.length + 1,
        active: true,
      }),
    });
    if (res.ok) {
      nameInput.value = '';
      subInput.value = '';
      await loadAdminCatalog();
      showBanner('Categoria criada.');
    }
  });

  // Change definitive password (Argon2id)
  document.getElementById('password-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msgEl = document.getElementById('pwd-msg')!;
    const currentPassword = (document.getElementById('pwd-current') as HTMLInputElement).value;
    const newPassword = (document.getElementById('pwd-new') as HTMLInputElement).value;
    const res = await apiFetch('/api/admin/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    msgEl.textContent = res.ok
      ? 'Senha definitiva atualizada em hash Argon2id.'
      : data.error || 'Não foi possível alterar a senha.';
  });

  // Double confirmation delete modal
  document.getElementById('delete-cancel-btn')?.addEventListener('click', () => {
    document.getElementById('delete-modal')!.hidden = true;
    deleteTarget = null;
  });

  document.getElementById('delete-confirm-btn')?.addEventListener('click', async () => {
    if (!deleteTarget) return;
    const inputVal = (document.getElementById('delete-confirm-input') as HTMLInputElement).value.trim();
    const errEl = document.getElementById('delete-modal-error')!;
    if (inputVal !== deleteTarget.name.trim()) {
      errEl.textContent = 'O nome digitado não confere exatamente.';
      errEl.hidden = false;
      return;
    }

    const res = await apiFetch(`/api/admin/products/${deleteTarget.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmName: inputVal }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'Erro ao apagar.';
      errEl.hidden = false;
      return;
    }
    document.getElementById('delete-modal')!.hidden = true;
    deleteTarget = null;
    await loadAdminCatalog();
    showBanner('Peça removida após confirmação dupla.');
  });
}

async function bootstrapAdmin(): Promise<void> {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  gsap.ticker.lagSmoothing(0);

  if (!reducedMotion) {
    const lenis = new Lenis({ duration: 1.0, smoothWheel: true });
    gsap.ticker.add((t) => lenis.raf(t * 1000));
  }

  gsap.from('.reveal-admin', {
    opacity: 0,
    y: reducedMotion ? 0 : 18,
    duration: 0.6,
    ease: 'power2.out',
    clearProps: 'transform,opacity',
  });

  initDashboardEvents();

  // Check Turnstile config + existing session
  try {
    const cfgRes = await apiFetch('/api/auth/config');
    if (cfgRes.ok) {
      const cfg = (await cfgRes.json()) as { turnstileSiteKey: string | null };
      if (cfg.turnstileSiteKey) {
        loadTurnstileScript(cfg.turnstileSiteKey);
      }
    }
  } catch {
    // Continue gracefully
  }

  try {
    const meRes = await apiFetch('/api/auth/me');
    if (meRes.ok) {
      const me = (await meRes.json()) as {
        authenticated: boolean;
        email: string;
        mustChangePassword: boolean;
        csrfToken: string;
      };
      if (me.authenticated) {
        csrfToken = me.csrfToken;
        enterDashboard(me.email, me.mustChangePassword);
      }
    }
  } catch {
    // Stay on login
  }

  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error')!;
    errEl.hidden = true;

    const email = (document.getElementById('login-email') as HTMLInputElement).value.trim();
    const password = (document.getElementById('login-password') as HTMLInputElement).value;

    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password,
        turnstileToken: turnstileToken || undefined,
      }),
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'Falha na autenticação.';
      errEl.hidden = false;
      window.turnstile?.reset();
      turnstileToken = '';
      return;
    }

    const data = (await res.json()) as {
      email: string;
      mustChangePassword: boolean;
      csrfToken: string;
    };
    csrfToken = data.csrfToken;
    enterDashboard(data.email, data.mustChangePassword);
  });
}

void bootstrapAdmin();
