import { z } from 'zod';

const cleanString = (min: number, max: number) =>
  z.string().trim().min(min).max(max);

export const StrongPasswordSchema = z
  .string()
  .min(12)
  .max(200)
  .refine((v) => /[a-zA-Z]/.test(v), 'Deve conter letras')
  .refine((v) => /\d/.test(v), 'Deve conter números')
  .refine((v) => /[^a-zA-Z0-9\s]/.test(v), 'Deve conter símbolos');

export const SetupSchema = z
  .object({
    email: z.string().trim().email().max(180),
    password: StrongPasswordSchema,
    confirmPassword: z.string().min(1).max(200),
  })
  .strict()
  .refine((d) => d.password === d.confirmPassword, {
    message: 'As senhas não conferem.',
    path: ['confirmPassword'],
  });

export const LoginSchema = z
  .object({
    email: z.string().trim().email().max(180),
    password: z.string().min(1).max(200),
  })
  .strict();

export const ChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(200),
    newPassword: StrongPasswordSchema,
  })
  .strict();

export const SettingsSchema = z
  .object({
    cepOrigem: z
      .string()
      .transform((v) => v.replace(/\D/g, ''))
      .refine((v) => v === '' || /^\d{8}$/.test(v), 'CEP inválido.'),
  })
  .strict();

export const CategorySchema = z
  .object({
    name: cleanString(2, 60),
    subtitle: z.string().trim().max(140).default(''),
    sortOrder: z.number().int().min(0).max(9999).default(0),
    isFeatured: z.boolean().default(false),
    active: z.boolean().default(true),
  })
  .strict();

export const CategoryUpdateSchema = z
  .object({
    name: cleanString(2, 60).optional(),
    subtitle: z.string().trim().max(140).optional(),
    active: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
    isFeatured: z.boolean().optional(),
  })
  .strict();

export const CategoryDeleteSchema = z
  .object({
    confirmName: cleanString(2, 60),
    targetCategoryId: cleanString(2, 80).optional(),
  })
  .strict();

export const CategoryReorderSchema = z
  .object({
    orderedIds: z.array(cleanString(2, 80)).min(1).max(100),
  })
  .strict();

export const ProductSchema = z
  .object({
    categoryId: cleanString(2, 80),
    name: cleanString(2, 120),
    brand: cleanString(1, 80),
    priceCents: z.number().int().min(100).max(50000000),
    sizeType: z.enum(['ml', 'none']).default('ml'),
    sizes: z.array(cleanString(1, 30)).max(12).default([]),
    isUnique: z.boolean().default(false),
    isFeatured: z.boolean().default(false),
    weightGrams: z.number().int().min(0).max(30000),
    lengthCm: z.number().int().min(0).max(150),
    widthCm: z.number().int().min(0).max(150),
    heightCm: z.number().int().min(0).max(150),
    description: z.string().trim().max(400).default(''),
    active: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(9999).default(0),
    idempotencyKey: z.string().trim().min(8).max(120).optional(),
    imageHashes: z.array(z.string().trim().min(16).max(128)).max(5).default([]),
  })
  .strict()
  .refine((d) => d.sizeType === 'none' || d.sizes.length >= 1, {
    message: 'Informe ao menos um tamanho em ml.',
    path: ['sizes'],
  });

export const ProductToggleSchema = z
  .object({
    active: z.boolean(),
  })
  .strict();

export const ProductDeleteSchema = z
  .object({
    confirmName: cleanString(2, 120),
  })
  .strict();

const ShippingItemSchema = z
  .object({
    productId: cleanString(2, 80),
    qty: z.number().int().min(1).max(50),
    weightGrams: z.number().int().min(0).max(30000).optional(),
    lengthCm: z.number().int().min(0).max(150).optional(),
    widthCm: z.number().int().min(0).max(150).optional(),
    heightCm: z.number().int().min(0).max(150).optional(),
  })
  .strict();

export const ShippingQuoteSchema = z
  .object({
    cepDestino: z.string().transform((v) => v.replace(/\D/g, '')).pipe(z.string().regex(/^\d{8}$/)),
    items: z.array(ShippingItemSchema).min(1).max(30),
  })
  .strict();

export const CartQuoteSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            productId: cleanString(2, 80),
            size: z.string().trim().max(30).default(''),
            qty: z.number().int().min(1).max(50),
          })
          .strict()
      )
      .min(1)
      .max(30),
    cepDestino: z
      .string()
      .transform((v) => v.replace(/\D/g, ''))
      .pipe(z.string().regex(/^\d{8}$/))
      .optional(),
    shippingCode: z.enum(['04510', '04014']).optional(),
  })
  .strict();
