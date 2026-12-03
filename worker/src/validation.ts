import { z } from 'zod';

const cleanString = (min: number, max: number) =>
  z.string().trim().min(min).max(max);

export const LoginSchema = z
  .object({
    email: z.string().trim().email().max(180),
    password: z.string().min(4).max(200),
    turnstileToken: z.string().trim().max(4096).optional(),
  })
  .strict();

export const ChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(4).max(200),
    newPassword: z.string().min(10).max(200),
  })
  .strict();

export const CategorySchema = z
  .object({
    name: cleanString(2, 60),
    subtitle: z.string().trim().max(140).default(''),
    sortOrder: z.number().int().min(0).max(9999).default(0),
    active: z.boolean().default(true),
  })
  .strict();

export const ProductSchema = z
  .object({
    categoryId: cleanString(2, 80),
    name: cleanString(2, 120),
    brand: cleanString(1, 80),
    priceCents: z.number().int().min(100).max(50000000),
    sizes: z.array(cleanString(1, 30)).min(1).max(12),
    weightGrams: z.number().int().min(0).max(30000),
    lengthCm: z.number().int().min(0).max(150),
    widthCm: z.number().int().min(0).max(150),
    heightCm: z.number().int().min(0).max(150),
    description: z.string().trim().max(400).default(''),
    active: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(9999).default(0),
  })
  .strict();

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
            size: cleanString(1, 30),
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
