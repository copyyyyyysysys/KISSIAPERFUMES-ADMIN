import type { Env, ProductRow } from './types';

export interface ShippingOption {
  code: '04510' | '04014';
  serviceName: 'PAC' | 'SEDEX';
  priceCents: number;
  deliveryDays: number | null;
}

export interface ShippingQuoteResult {
  available: boolean;
  source: 'correios-cws' | 'apify-correios' | 'unavailable';
  reason?: 'missing_origin' | 'missing_dimensions' | 'correios_unavailable';
  message: string;
  whatsappUrl: string;
  options: ShippingOption[];
}

interface PackageSpec {
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
}

function aggregatePackages(items: Array<{ product: ProductRow; qty: number }>): PackageSpec | null {
  let totalWeight = 0;
  let maxLength = 0;
  let maxWidth = 0;
  let totalHeight = 0;

  for (const { product, qty } of items) {
    if (
      product.weight_grams <= 0 ||
      product.length_cm <= 0 ||
      product.width_cm <= 0 ||
      product.height_cm <= 0
    ) {
      return null;
    }
    totalWeight += product.weight_grams * qty;
    maxLength = Math.max(maxLength, product.length_cm);
    maxWidth = Math.max(maxWidth, product.width_cm);
    totalHeight += product.height_cm * qty;
  }

  return {
    weightGrams: Math.min(30000, Math.max(50, totalWeight)),
    lengthCm: Math.min(100, Math.max(16, maxLength)),
    widthCm: Math.min(100, Math.max(11, maxWidth)),
    heightCm: Math.min(100, Math.max(2, totalHeight)),
  };
}

function parseBrPriceToCents(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 100);
  }
  if (typeof raw === 'string') {
    const normalized = raw.replace(/[^\d,.-]/g, '').replace('.', '').replace(',', '.');
    const num = Number.parseFloat(normalized);
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num * 100);
    }
  }
  return null;
}

async function quoteViaCorreiosCws(
  env: Env,
  cepOrigem: string,
  cepDestino: string,
  pkg: PackageSpec
): Promise<ShippingOption[] | null> {
  if (!env.CORREIOS_USER || !env.CORREIOS_ACCESS_CODE || !env.CORREIOS_CARTAO) {
    return null;
  }

  const basic = btoa(`${env.CORREIOS_USER}:${env.CORREIOS_ACCESS_CODE}`);
  const authRes = await fetch('https://api.correios.com.br/token/v1/autentica/cartaopostagem', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ numero: env.CORREIOS_CARTAO }),
  });

  if (!authRes.ok) return null;
  const authData = (await authRes.json()) as { token?: string };
  if (!authData.token) return null;

  const codes: Array<{ code: '04510' | '04014'; name: 'PAC' | 'SEDEX' }> = [
    { code: '04510', name: 'PAC' },
    { code: '04014', name: 'SEDEX' },
  ];

  const priceRes = await fetch('https://api.correios.com.br/preco/v1/nacional', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authData.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      idLote: '1',
      parametrosProduto: codes.map((c, idx) => ({
        coProduto: c.code,
        nuRequisicao: String(idx + 1),
        cepOrigem,
        cepDestino,
        psObjeto: String(pkg.weightGrams),
        tpObjeto: '2',
        comprimento: String(pkg.lengthCm),
        largura: String(pkg.widthCm),
        altura: String(pkg.heightCm),
      })),
    }),
  });

  if (!priceRes.ok) return null;
  const priceList = (await priceRes.json()) as Array<{
    coProduto?: string;
    pcFinal?: string | number;
    txErro?: string;
  }>;

  const prazoRes = await fetch('https://api.correios.com.br/prazo/v1/nacional', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authData.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      idLote: '1',
      parametrosPrazo: codes.map((c, idx) => ({
        coProduto: c.code,
        nuRequisicao: String(idx + 1),
        cepOrigem,
        cepDestino,
      })),
    }),
  });

  const prazoMap = new Map<string, number>();
  if (prazoRes.ok) {
    const prazoList = (await prazoRes.json()) as Array<{ coProduto?: string; prazoEntrega?: number }>;
    if (Array.isArray(prazoList)) {
      for (const p of prazoList) {
        if (p.coProduto && typeof p.prazoEntrega === 'number') {
          prazoMap.set(p.coProduto, p.prazoEntrega);
        }
      }
    }
  }

  const options: ShippingOption[] = [];
  if (Array.isArray(priceList)) {
    for (const c of codes) {
      const entry = priceList.find((item) => item.coProduto === c.code && !item.txErro);
      const priceCents = entry ? parseBrPriceToCents(entry.pcFinal) : null;
      if (priceCents) {
        options.push({
          code: c.code,
          serviceName: c.name,
          priceCents,
          deliveryDays: prazoMap.get(c.code) ?? null,
        });
      }
    }
  }

  return options.length > 0 ? options : null;
}

async function quoteViaApify(
  env: Env,
  cepOrigem: string,
  cepDestino: string,
  pkg: PackageSpec
): Promise<ShippingOption[] | null> {
  if (!env.APIFY_TOKEN || !env.APIFY_ACTOR_ID) {
    return null;
  }

  const endpoint = `https://api.apify.com/v2/acts/${encodeURIComponent(env.APIFY_ACTOR_ID)}/run-sync-get-dataset-items?token=${encodeURIComponent(env.APIFY_TOKEN)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      cepOrigem,
      cepDestino,
      pesoGramas: pkg.weightGrams,
      comprimentoCm: pkg.lengthCm,
      larguraCm: pkg.widthCm,
      alturaCm: pkg.heightCm,
      servicos: ['04510', '04014'],
    }),
  });

  if (!res.ok) return null;
  const rows = (await res.json()) as Array<{
    codigo?: string;
    valor?: string | number;
    prazo?: number | string;
  }>;

  const options: ShippingOption[] = [];
  if (Array.isArray(rows)) {
    for (const code of ['04510', '04014'] as const) {
      const match = rows.find((r) => String(r.codigo) === code);
      const priceCents = match ? parseBrPriceToCents(match.valor) : null;
      if (priceCents) {
        const parsedDays = match?.prazo ? Number.parseInt(String(match.prazo), 10) : NaN;
        options.push({
          code,
          serviceName: code === '04510' ? 'PAC' : 'SEDEX',
          priceCents,
          deliveryDays: Number.isFinite(parsedDays) ? parsedDays : null,
        });
      }
    }
  }
  return options.length > 0 ? options : null;
}

export async function calculateCorreiosShipping(
  env: Env,
  cepOrigemRaw: string,
  cepDestino: string,
  items: Array<{ product: ProductRow; qty: number }>
): Promise<ShippingQuoteResult> {
  const whatsappUrl = env.WHATSAPP_URL || 'https://wa.me/559784251653';
  const cepOrigem = cepOrigemRaw.replace(/\D/g, '');

  if (!/^\d{8}$/.test(cepOrigem)) {
    return {
      available: false,
      source: 'unavailable',
      reason: 'missing_origin',
      message: 'CEP de origem ainda não configurado. Consulte o frete direto pelo WhatsApp.',
      whatsappUrl,
      options: [],
    };
  }

  const pkg = aggregatePackages(items);
  if (!pkg) {
    return {
      available: false,
      source: 'unavailable',
      reason: 'missing_dimensions',
      message: 'Peso ou dimensões deste item ainda não foram cadastrados. Consulte o frete pelo WhatsApp.',
      whatsappUrl,
      options: [],
    };
  }

  try {
    const cwsOptions = await quoteViaCorreiosCws(env, cepOrigem, cepDestino, pkg);
    if (cwsOptions) {
      return {
        available: true,
        source: 'correios-cws',
        message: 'Valores calculados pela tabela dos Correios.',
        whatsappUrl,
        options: cwsOptions,
      };
    }

    const apifyOptions = await quoteViaApify(env, cepOrigem, cepDestino, pkg);
    if (apifyOptions) {
      return {
        available: true,
        source: 'apify-correios',
        message: 'Valores calculados via Correios (Apify).',
        whatsappUrl,
        options: apifyOptions,
      };
    }
  } catch {
    // Fail closed without inventing prices
  }

  return {
    available: false,
    source: 'unavailable',
    reason: 'correios_unavailable',
    message: 'Serviço dos Correios indisponível no momento. Consulte o frete pelo WhatsApp.',
    whatsappUrl,
    options: [],
  };
}
