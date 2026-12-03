export interface Env {
  DB: D1Database;
  CATALOG_ORIGIN: string;
  ADMIN_ORIGIN: string;
  WHATSAPP_URL: string;
  ADMIN_EMAIL?: string;
  ADMIN_INITIAL_PASSWORD?: string;
  CEP_ORIGEM?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  CORREIOS_USER?: string;
  CORREIOS_ACCESS_CODE?: string;
  CORREIOS_CARTAO?: string;
  APIFY_TOKEN?: string;
  APIFY_ACTOR_ID?: string;
}

export interface CategoryRow {
  id: string;
  name: string;
  slug: string;
  subtitle: string;
  sort_order: number;
  active: number;
  created_at: number;
  updated_at: number;
}

export interface ProductRow {
  id: string;
  category_id: string;
  name: string;
  brand: string;
  price_cents: number;
  sizes_json: string;
  weight_grams: number;
  length_cm: number;
  width_cm: number;
  height_cm: number;
  description: string;
  active: number;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export interface ProductImageMetaRow {
  id: string;
  product_id: string;
  byte_size: number;
  width: number;
  height: number;
  sort_order: number;
}

export interface AdminUserRow {
  id: string;
  email: string;
  password_hash: string;
  must_change_password: number;
  failed_attempts: number;
  locked_until: number;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: string;
  token_hash: string;
  csrf_token: string;
  user_id: string;
  expires_at: number;
  created_at: number;
}
