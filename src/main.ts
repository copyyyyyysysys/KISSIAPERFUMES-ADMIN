import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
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
  sizeType: 'ml' | 'none';
  sizes: string[];
  isUnique: boolean;
  isFeatured: boolean;
  sortOrder: number;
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
  isFeatured: boolean;
  active: boolean;
  products: AdminProduct[];
}

let csrfToken = '';
let adminCategories: AdminCategory[] = [];
let pendingWebpImages: ConvertedWebpResult[] = [];
let editingExistingImages: ProductImage[] = [];
let deleteTarget: { id: string; name: string } | null = null;
let editCatTarget: AdminCategory | null = null;
let deleteCatTarget: AdminCategory | null = null;
let isSavingProduct = false;
let currentIdempotencyKey = '';

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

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

function formatCepMask(value: string): string {
  const digits = value.replace(/\D/g, '').slice(0, 8);
  return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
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

function syncSizeTypeInput(): void {
  const sizeTypeEl = document.getElementById('prod-size-type') as HTMLSelectElement | null;
  const sizesInput = document.getElementById('prod-sizes') as HTMLInputElement | null;
  if (!sizeTypeEl || !sizesInput) return;
  const isNone = sizeTypeEl.value === 'none';
  sizesInput.disabled = isNone;
  if (isNone) {
    sizesInput.value = '';
    sizesInput.placeholder = 'Sem tamanho (campo vazio)';
  } else {
    sizesInput.placeholder = 'Ex.: 50ml, 100ml';
  }
}

function resetProductForm(): void {
  (document.getElementById('prod-id') as HTMLInputElement).value = '';
  (document.getElementById('prod-name') as HTMLInputElement).value = '';
  (document.getElementById('prod-brand') as HTMLInputElement).value = '';
  (document.getElementById('prod-price') as HTMLInputElement).value = '';
  (document.getElementById('prod-size-type') as HTMLSelectElement).value = 'ml';
  (document.getElementById('prod-sizes') as HTMLInputElement).value = '50ml, 100ml';
  (document.getElementById('prod-is-unique') as HTMLSelectElement).value = 'false';
  (document.getElementById('prod-is-featured') as HTMLSelectElement).value = 'false';
  (document.getElementById('prod-sort-order') as HTMLInputElement).value = '0';
  syncSizeTypeInput();
  (document.getElementById('prod-weight') as HTMLInputElement).value = '450';
  (document.getElementById('prod-length') as HTMLInputElement).value = '18';
  (document.getElementById('prod-width') as HTMLInputElement).value = '14';
  (document.getElementById('prod-height') as HTMLInputElement).value = '10';
  (document.getElementById('prod-active') as HTMLSelectElement).value = 'true';
  (document.getElementById('prod-description') as HTMLTextAreaElement).value = '';
  (document.getElementById('prod-photo-input') as HTMLInputElement).value = '';
  document.getElementById('product-form-title')!.textContent = 'Cadastrar Novo Perfume';
  document.getElementById('photo-conversion-info')!.textContent = '';
  const formErrEl = document.getElementById('product-form-error')!;
  formErrEl.innerHTML = '';
  formErrEl.hidden = true;
  currentIdempotencyKey = generateIdempotencyKey();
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
  (document.getElementById('prod-size-type') as HTMLSelectElement).value = p.sizeType || 'ml';
  (document.getElementById('prod-sizes') as HTMLInputElement).value = p.sizes.join(', ');
  (document.getElementById('prod-is-unique') as HTMLSelectElement).value = p.isUnique === true ? 'true' : 'false';
  (document.getElementById('prod-is-featured') as HTMLSelectElement).value = p.isFeatured ? 'true' : 'false';
  (document.getElementById('prod-sort-order') as HTMLInputElement).value = String(p.sortOrder ?? 0);
  syncSizeTypeInput();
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

function renderAdminCatalog(cepOrigem: string): void {
  const listEl = document.getElementById('admin-categories-list');
  const catSelect = document.getElementById('prod-category') as HTMLSelectElement | null;
  const catCards = document.getElementById('categories-table-wrap');
  const cepInput = document.getElementById('cfg-cep-origem') as HTMLInputElement | null;

  if (cepInput && !cepInput.value && cepOrigem) {
    cepInput.value = formatCepMask(cepOrigem);
  }

  if (catSelect) {
    catSelect.innerHTML =
      adminCategories.length === 0
        ? '<option value="">Crie uma categoria primeiro</option>'
        : adminCategories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
  }

  if (catCards) {
    catCards.innerHTML =
      adminCategories.length === 0
        ? '<p style="text-align:center;color:var(--white-soft);">Nenhuma categoria cadastrada.</p>'
        : adminCategories
            .map(
              (c, idx) => `
              <div class="panel-box category-control-row">
                <div>
                  <strong>${escapeHtml(c.name)}</strong>
                  ${c.isFeatured ? '<span class="status-pill" style="margin-left:8px;">Seção principal</span>' : ''}
                  ${!c.active ? '<span class="status-pill is-inactive" style="margin-left:8px;">Oculta no catálogo</span>' : ''}
                  <p style="margin:4px 0 0;color:var(--white-soft);">${escapeHtml(c.subtitle || 'Sem subtítulo')} · ${c.products.length} peça(s)</p>
                </div>
                <div class="category-order-actions">
                  <button type="button" class="btn-outline btn-compact" data-cat-move="up" data-cat-idx="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="Mover para cima">↑</button>
                  <button type="button" class="btn-outline btn-compact" data-cat-move="down" data-cat-idx="${idx}" ${idx === adminCategories.length - 1 ? 'disabled' : ''} aria-label="Mover para baixo">↓</button>
                  <input type="number" class="order-num-input" min="0" max="9999" value="${c.sortOrder}" data-cat-order-input="${escapeHtml(c.id)}" aria-label="Ordem da categoria" />
                  <button type="button" class="btn-outline btn-compact" data-cat-save-order="${escapeHtml(c.id)}">Salvar ordem</button>
                  <button type="button" class="btn-outline btn-compact" data-cat-principal="${escapeHtml(c.id)}" data-next-principal="${c.isFeatured ? 'false' : 'true'}">
                    ${c.isFeatured ? 'Remover principal' : 'Seção principal'}
                  </button>
                  <button type="button" class="btn-outline btn-compact" data-cat-toggle-active="${escapeHtml(c.id)}" data-next-active="${c.active ? 'false' : 'true'}">
                    ${c.active ? 'Ocultar' : 'Exibir no catálogo'}
                  </button>
                  <button type="button" class="btn-outline btn-compact" data-cat-edit="${escapeHtml(c.id)}">Editar</button>
                  <button type="button" class="btn-outline btn-compact" data-cat-delete="${escapeHtml(c.id)}">Excluir</button>
                </div>
              </div>
            `
            )
            .join('');

    catCards.querySelectorAll<HTMLButtonElement>('[data-cat-move]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.catIdx);
        const dir = btn.dataset.catMove;
        const ids = adminCategories.map((c) => c.id);
        const targetIdx = dir === 'up' ? idx - 1 : idx + 1;
        if (targetIdx < 0 || targetIdx >= ids.length) return;
        [ids[idx], ids[targetIdx]] = [ids[targetIdx], ids[idx]];
        const res = await apiFetch('/api/admin/categories/reorder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderedIds: ids }),
        });
        if (res.ok) {
          showBanner('Ordem das seções atualizada.');
          await loadAdminCatalog();
        }
      });
    });

    catCards.querySelectorAll<HTMLButtonElement>('[data-cat-save-order]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.catSaveOrder!;
        const input = catCards.querySelector<HTMLInputElement>(`[data-cat-order-input="${id}"]`);
        const sortOrder = Math.max(0, Number(input?.value || 0));
        const res = await apiFetch(`/api/admin/categories/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sortOrder }),
        });
        if (res.ok) {
          showBanner('Posição numérica salva.');
          await loadAdminCatalog();
        }
      });
    });

    catCards.querySelectorAll<HTMLButtonElement>('[data-cat-principal]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.catPrincipal!;
        const isFeatured = btn.dataset.nextPrincipal === 'true';
        const res = await apiFetch(`/api/admin/categories/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isFeatured }),
        });
        if (res.ok) {
          showBanner(isFeatured ? 'Seção marcada como principal.' : 'Seção principal removida.');
          await loadAdminCatalog();
        }
      });
    });

    catCards.querySelectorAll<HTMLButtonElement>('[data-cat-toggle-active]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.catToggleActive!;
        const active = btn.dataset.nextActive === 'true';
        const res = await apiFetch(`/api/admin/categories/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active }),
        });
        if (res.ok) {
          showBanner(active ? 'Categoria visível no catálogo.' : 'Categoria oculta no catálogo público.');
          await loadAdminCatalog();
        }
      });
    });

    catCards.querySelectorAll<HTMLButtonElement>('[data-cat-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = adminCategories.find((c) => c.id === btn.dataset.catEdit);
        if (!cat) return;
        editCatTarget = cat;
        (document.getElementById('edit-cat-name') as HTMLInputElement).value = cat.name;
        (document.getElementById('edit-cat-subtitle') as HTMLInputElement).value = cat.subtitle || '';
        document.getElementById('edit-cat-error')!.hidden = true;
        document.getElementById('edit-category-modal')!.hidden = false;
      });
    });

    catCards.querySelectorAll<HTMLButtonElement>('[data-cat-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = adminCategories.find((c) => c.id === btn.dataset.catDelete);
        if (!cat) return;
        deleteCatTarget = cat;

        const otherCats = adminCategories.filter((c) => c.id !== cat.id);
        const hasProducts = cat.products.length > 0;
        const targetWrap = document.getElementById('delete-cat-target-wrap')!;
        const targetSelect = document.getElementById('delete-cat-target') as HTMLSelectElement;
        const confirmWrap = document.getElementById('delete-cat-confirm-wrap')!;
        const confirmBtn = document.getElementById('delete-cat-confirm-btn') as HTMLButtonElement;
        const errEl = document.getElementById('delete-cat-error')!;
        const descEl = document.getElementById('delete-cat-desc')!;

        (document.getElementById('delete-cat-confirm-input') as HTMLInputElement).value = '';
        errEl.hidden = true;

        if (hasProducts && otherCats.length === 0) {
          targetWrap.hidden = true;
          confirmWrap.hidden = true;
          confirmBtn.disabled = true;
          descEl.textContent = `A categoria "${cat.name}" possui ${cat.products.length} peça(s).`;
          errEl.textContent = 'Crie outra categoria antes de excluir esta, para que os produtos tenham para onde ir.';
          errEl.hidden = false;
        } else if (hasProducts) {
          targetWrap.hidden = false;
          confirmWrap.hidden = false;
          confirmBtn.disabled = false;
          targetSelect.innerHTML = otherCats
            .map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.name)}</option>`)
            .join('');
          descEl.textContent = `A categoria "${cat.name}" possui ${cat.products.length} peça(s). Escolha o destino para movê-las antes de confirmar a exclusão.`;
        } else {
          targetWrap.hidden = true;
          confirmWrap.hidden = false;
          confirmBtn.disabled = false;
          descEl.textContent = `A categoria "${cat.name}" está vazia. Confirme o nome para excluir.`;
        }

        document.getElementById('delete-category-modal')!.hidden = false;
      });
    });
  }

  if (!listEl) return;

  if (adminCategories.length === 0) {
    listEl.innerHTML =
      '<p style="text-align:center;color:var(--white-soft);">Crie uma categoria na aba "Categorias" para começar a cadastrar seus perfumes.</p>';
    return;
  }

  listEl.innerHTML = adminCategories
    .map(
      (cat) => `
      <div class="admin-category-block">
        <h3>${escapeHtml(cat.name)}</h3>
        ${
          cat.products.length === 0
            ? '<p style="text-align:center;color:var(--white-soft);">Nenhuma peça cadastrada nesta categoria.</p>'
            : `<div class="admin-products-grid">
                ${cat.products
                  .map(
                    (p) => `
                  <article class="admin-product-card">
                    <div class="admin-product-top">
                      <img src="${escapeHtml(p.images[0]?.url || '/logo-kissia-sm.webp')}" alt="${escapeHtml(p.name)}" class="admin-product-thumb" />
                      <div class="admin-product-info">
                        <h4>${escapeHtml(p.name)} ${p.isFeatured ? '<span class="status-pill">Destaque</span>' : ''}</h4>
                        <p>${escapeHtml(p.brand)} · ${escapeHtml(formatBRL(p.priceCents))}</p>
                        <p>${p.sizeType === 'none' ? 'Sem tamanho' : `Tamanhos: ${escapeHtml(p.sizes.join(', '))}`} · ${p.isUnique ? 'Peça única' : 'Qtd. livre'} · Ordem ${p.sortOrder}</p>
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
  const data = (await res.json()) as { categories: AdminCategory[]; cepOrigem: string };
  adminCategories = data.categories || [];
  renderAdminCatalog(data.cepOrigem || '');
}

function enterDashboard(email: string): void {
  document.getElementById('setup-screen')!.hidden = true;
  document.getElementById('login-screen')!.hidden = true;
  document.getElementById('dashboard-shell')!.hidden = false;
  document.getElementById('admin-email-badge')!.textContent = email;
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

  document.getElementById('prod-size-type')?.addEventListener('change', syncSizeTypeInput);
  document.getElementById('product-form')?.addEventListener('input', () => {
    currentIdempotencyKey = generateIdempotencyKey();
  });

  // Save product + upload WebP binaries to D1 BLOB
  document.getElementById('product-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSavingProduct) return;

    const errEl = document.getElementById('product-form-error')!;
    errEl.innerHTML = '';
    errEl.hidden = true;

    const id = (document.getElementById('prod-id') as HTMLInputElement).value.trim();
    const categoryId = (document.getElementById('prod-category') as HTMLSelectElement).value;
    const priceCents = parsePriceToCents((document.getElementById('prod-price') as HTMLInputElement).value);
    const sizeType = ((document.getElementById('prod-size-type') as HTMLSelectElement).value === 'none'
      ? 'none'
      : 'ml') as 'ml' | 'none';
    const sizes =
      sizeType === 'none'
        ? []
        : (document.getElementById('prod-sizes') as HTMLInputElement).value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

    if (!categoryId || priceCents < 100 || (sizeType === 'ml' && sizes.length === 0)) {
      errEl.textContent =
        sizeType === 'ml'
          ? 'Selecione uma categoria, informe preço válido e pelo menos um tamanho em ml.'
          : 'Selecione uma categoria e informe um preço válido.';
      errEl.hidden = false;
      return;
    }

    const saveBtn = document.getElementById('save-product-btn') as HTMLButtonElement | null;
    const saveBtnSpan = saveBtn?.querySelector('span');
    isSavingProduct = true;
    if (saveBtn) saveBtn.disabled = true;
    if (saveBtnSpan) saveBtnSpan.textContent = 'Salvando...';

    try {
      if (!currentIdempotencyKey) {
        currentIdempotencyKey = generateIdempotencyKey();
      }

      const payload = {
        categoryId,
        name: (document.getElementById('prod-name') as HTMLInputElement).value.trim(),
        brand: (document.getElementById('prod-brand') as HTMLInputElement).value.trim(),
        priceCents,
        sizeType,
        sizes,
        isUnique: (document.getElementById('prod-is-unique') as HTMLSelectElement).value === 'true',
        isFeatured: (document.getElementById('prod-is-featured') as HTMLSelectElement).value === 'true',
        weightGrams: Number((document.getElementById('prod-weight') as HTMLInputElement).value),
        lengthCm: Number((document.getElementById('prod-length') as HTMLInputElement).value),
        widthCm: Number((document.getElementById('prod-width') as HTMLInputElement).value),
        heightCm: Number((document.getElementById('prod-height') as HTMLInputElement).value),
        description: (document.getElementById('prod-description') as HTMLTextAreaElement).value.trim(),
        active: (document.getElementById('prod-active') as HTMLSelectElement).value === 'true',
        sortOrder: Math.max(0, Number((document.getElementById('prod-sort-order') as HTMLInputElement).value || 0)),
        idempotencyKey: id ? undefined : currentIdempotencyKey,
        imageHashes: pendingWebpImages.map((img) => img.sha256),
      };

      const res = await apiFetch(id ? `/api/admin/products/${id}` : '/api/admin/products', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; existingProductId?: string };
        errEl.textContent = data.error || 'Erro ao salvar peça.';
        if (res.status === 409 && data.existingProductId) {
          const existingId = data.existingProductId;
          const goBtn = document.createElement('button');
          goBtn.type = 'button';
          goBtn.className = 'btn-outline btn-compact';
          goBtn.style.marginLeft = '10px';
          goBtn.textContent = 'Ir para a peça existente';
          goBtn.addEventListener('click', () => {
            const existingProduct = adminCategories.flatMap((c) => c.products).find((p) => p.id === existingId);
            if (existingProduct) {
              startEditProduct(existingProduct);
            } else {
              switchView('catalog');
            }
          });
          errEl.appendChild(goBtn);
        }
        errEl.hidden = false;
        return;
      }

      const savedId = id || ((await res.json()) as { id: string }).id;
      if (!id) {
        (document.getElementById('prod-id') as HTMLInputElement).value = savedId;
      }

      for (let i = 0; i < pendingWebpImages.length; i++) {
        const img = pendingWebpImages[i];
        const binary = new Uint8Array(await img.blob.arrayBuffer());
        const uploadRes = await apiFetch(`/api/admin/products/${savedId}/images`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/webp' },
          body: binary,
        });
        if (!uploadRes.ok) {
          const upErr = (await uploadRes.json().catch(() => ({}))) as { error?: string };
          pendingWebpImages = pendingWebpImages.slice(i);
          renderPhotoPreviews();
          await loadAdminCatalog();
          errEl.textContent = upErr.error || 'Não foi possível salvar a foto. Tente outra imagem ou reduza o arquivo.';
          errEl.hidden = false;
          return;
        }
      }

      pendingWebpImages = [];
      currentIdempotencyKey = generateIdempotencyKey();
      await loadAdminCatalog();
      switchView('catalog');
      showBanner('Peça salva com sucesso no banco D1.');
    } finally {
      isSavingProduct = false;
      if (saveBtn) saveBtn.disabled = false;
      if (saveBtnSpan) saveBtnSpan.textContent = 'Salvar peça';
    }
  });

  // Create category
  document.getElementById('category-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('category-form-error')!;
    errEl.hidden = true;
    const nameInput = document.getElementById('cat-name') as HTMLInputElement;
    const subInput = document.getElementById('cat-subtitle') as HTMLInputElement;
    const featSelect = document.getElementById('cat-featured') as HTMLSelectElement;
    const activeSelect = document.getElementById('cat-active') as HTMLSelectElement;
    const res = await apiFetch('/api/admin/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: nameInput.value.trim(),
        subtitle: subInput.value.trim(),
        sortOrder: adminCategories.length + 1,
        isFeatured: featSelect.value === 'true',
        active: activeSelect.value === 'true',
      }),
    });
    if (res.ok) {
      nameInput.value = '';
      subInput.value = '';
      featSelect.value = 'false';
      activeSelect.value = 'true';
      await loadAdminCatalog();
      showBanner('Categoria criada.');
    } else {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'Não foi possível criar a categoria.';
      errEl.hidden = false;
    }
  });

  // Edit category modal
  document.getElementById('edit-cat-cancel-btn')?.addEventListener('click', () => {
    document.getElementById('edit-category-modal')!.hidden = true;
    editCatTarget = null;
  });

  document.getElementById('edit-category-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editCatTarget) return;
    const errEl = document.getElementById('edit-cat-error')!;
    errEl.hidden = true;

    const name = (document.getElementById('edit-cat-name') as HTMLInputElement).value.trim();
    const subtitle = (document.getElementById('edit-cat-subtitle') as HTMLInputElement).value.trim();

    const res = await apiFetch(`/api/admin/categories/${editCatTarget.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, subtitle }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'Não foi possível salvar a categoria.';
      errEl.hidden = false;
      return;
    }
    document.getElementById('edit-category-modal')!.hidden = true;
    editCatTarget = null;
    await loadAdminCatalog();
    showBanner('Categoria atualizada.');
  });

  // Delete category modal (double confirmation + transactional move)
  document.getElementById('delete-cat-cancel-btn')?.addEventListener('click', () => {
    document.getElementById('delete-category-modal')!.hidden = true;
    deleteCatTarget = null;
  });

  document.getElementById('delete-cat-confirm-btn')?.addEventListener('click', async () => {
    if (!deleteCatTarget) return;
    const errEl = document.getElementById('delete-cat-error')!;
    errEl.hidden = true;

    const confirmName = (document.getElementById('delete-cat-confirm-input') as HTMLInputElement).value.trim();
    if (confirmName !== deleteCatTarget.name.trim()) {
      errEl.textContent = 'O nome digitado não confere exatamente com a categoria.';
      errEl.hidden = false;
      return;
    }

    const payload: { confirmName: string; targetCategoryId?: string } = { confirmName };
    if (deleteCatTarget.products.length > 0) {
      const targetId = (document.getElementById('delete-cat-target') as HTMLSelectElement).value;
      if (!targetId) {
        errEl.textContent = 'Selecione uma categoria de destino.';
        errEl.hidden = false;
        return;
      }
      payload.targetCategoryId = targetId;
    }

    const res = await apiFetch(`/api/admin/categories/${deleteCatTarget.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'Não foi possível excluir a categoria.';
      errEl.hidden = false;
      return;
    }
    document.getElementById('delete-category-modal')!.hidden = true;
    deleteCatTarget = null;
    await loadAdminCatalog();
    showBanner('Categoria excluída e produtos preservados.');
  });

  // Save CEP de origem inside Admin (stored in D1)
  const cepInput = document.getElementById('cfg-cep-origem') as HTMLInputElement | null;
  cepInput?.addEventListener('input', () => {
    cepInput.value = formatCepMask(cepInput.value);
  });

  document.getElementById('settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msgEl = document.getElementById('settings-msg')!;
    const res = await apiFetch('/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cepOrigem: cepInput?.value || '' }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    msgEl.textContent = res.ok
      ? 'CEP de origem salvo com segurança no banco D1.'
      : data.error || 'Não foi possível salvar o CEP.';
  });

  // Change password (Argon2id)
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
      ? 'Senha atualizada com hash Argon2id.'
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

  try {
    const meRes = await apiFetch('/api/auth/me');
    if (meRes.ok) {
      const me = (await meRes.json()) as {
        needsSetup: boolean;
        authenticated: boolean;
        email?: string;
        csrfToken?: string;
      };
      if (me.needsSetup) {
        document.getElementById('setup-screen')!.hidden = false;
        document.getElementById('login-screen')!.hidden = true;
      } else if (me.authenticated && me.email && me.csrfToken) {
        csrfToken = me.csrfToken;
        enterDashboard(me.email);
      } else {
        document.getElementById('login-screen')!.hidden = false;
      }
    } else {
      document.getElementById('login-screen')!.hidden = false;
    }
  } catch {
    document.getElementById('login-screen')!.hidden = false;
  }

  // First-access setup form
  document.getElementById('setup-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('setup-error')!;
    errEl.hidden = true;

    const email = (document.getElementById('setup-email') as HTMLInputElement).value.trim();
    const password = (document.getElementById('setup-password') as HTMLInputElement).value;
    const confirmPassword = (document.getElementById('setup-confirm') as HTMLInputElement).value;

    const strongOk =
      password.length >= 12 &&
      /[a-zA-Z]/.test(password) &&
      /\d/.test(password) &&
      /[^a-zA-Z0-9\s]/.test(password);
    if (!strongOk) {
      errEl.textContent = 'A senha precisa ter 12 caracteres, com letras, números e símbolos.';
      errEl.hidden = false;
      return;
    }
    if (password !== confirmPassword) {
      errEl.textContent = 'As senhas não conferem.';
      errEl.hidden = false;
      return;
    }

    const res = await apiFetch('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, confirmPassword }),
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status === 403) {
        document.getElementById('setup-screen')!.hidden = true;
        document.getElementById('login-screen')!.hidden = false;
        return;
      }
      errEl.textContent = data.error || 'Não foi possível criar a conta agora. Tente novamente em instantes.';
      errEl.hidden = false;
      return;
    }

    const data = (await res.json()) as { email: string; csrfToken: string };
    csrfToken = data.csrfToken;
    enterDashboard(data.email);
  });

  // Login form
  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error')!;
    errEl.hidden = true;

    const email = (document.getElementById('login-email') as HTMLInputElement).value.trim();
    const password = (document.getElementById('login-password') as HTMLInputElement).value;

    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      errEl.textContent = data.error || 'E-mail ou senha inválidos.';
      errEl.hidden = false;
      return;
    }

    const data = (await res.json()) as { email: string; csrfToken: string };
    csrfToken = data.csrfToken;
    enterDashboard(data.email);
  });
}

void bootstrapAdmin();
