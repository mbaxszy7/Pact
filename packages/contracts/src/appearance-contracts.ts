import { z } from 'zod'

export const appearanceThemeSchema = z.enum(['system', 'light', 'dark'])
export type AppearanceTheme = z.infer<typeof appearanceThemeSchema>

export const windowMaterialSchema = z.enum(['system', 'solid', 'translucent'])
export type WindowMaterial = z.infer<typeof windowMaterialSchema>

export const MATERIAL_OPACITY_MIN = 70
export const MATERIAL_OPACITY_MAX = 100
export const materialOpacitySchema = z
  .number()
  .int()
  .min(MATERIAL_OPACITY_MIN)
  .max(MATERIAL_OPACITY_MAX)

export const appearanceTextSizeSchema = z.enum(['small', 'default', 'large', 'xl'])
export type AppearanceTextSize = z.infer<typeof appearanceTextSizeSchema>

export const appearanceConversationWidthSchema = z.enum(['standard', 'wide'])
export type AppearanceConversationWidth = z.infer<typeof appearanceConversationWidthSchema>

export const appearanceSettingsSchema = z.object({
  theme: appearanceThemeSchema,
  windowMaterial: windowMaterialSchema,
  materialOpacity: materialOpacitySchema,
  textSize: appearanceTextSizeSchema,
  conversationWidth: appearanceConversationWidthSchema,
  revision: z.number().int().nonnegative(),
})
export type AppearanceSettings = z.infer<typeof appearanceSettingsSchema>

export const appearanceSettingsUpdateSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    theme: appearanceThemeSchema.optional(),
    windowMaterial: windowMaterialSchema.optional(),
    materialOpacity: materialOpacitySchema.optional(),
    textSize: appearanceTextSizeSchema.optional(),
    conversationWidth: appearanceConversationWidthSchema.optional(),
  })
  .superRefine((value, context) => {
    if (
      value.theme === undefined &&
      value.windowMaterial === undefined &&
      value.materialOpacity === undefined &&
      value.textSize === undefined &&
      value.conversationWidth === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Appearance update must change at least one setting.',
      })
    }
  })
export type AppearanceSettingsUpdate = z.infer<typeof appearanceSettingsUpdateSchema>

export const appearanceSettingsResetSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
})
export type AppearanceSettingsReset = z.infer<typeof appearanceSettingsResetSchema>

export const appearanceFallbackReasonSchema = z.enum([
  'native_material_not_supported',
  'reduced_transparency',
  'high_contrast',
  'forced_colors',
  'native_material_initialization_failed',
])
export type AppearanceFallbackReason = z.infer<typeof appearanceFallbackReasonSchema>

export const appearanceEffectiveSettingsSchema = z.object({
  theme: z.enum(['light', 'dark']),
  windowMaterial: z.enum(['solid', 'translucent']),
  fallbackReason: appearanceFallbackReasonSchema.optional(),
  restartRequired: z.boolean().optional(),
  revision: z.number().int().nonnegative(),
})
export type AppearanceEffectiveSettings = z.infer<typeof appearanceEffectiveSettingsSchema>

export const appearanceSnapshotSchema = z.object({
  requested: appearanceSettingsSchema,
  effective: appearanceEffectiveSettingsSchema,
  projectionVersion: z.number().int().nonnegative(),
})
export type AppearanceSnapshot = z.infer<typeof appearanceSnapshotSchema>
