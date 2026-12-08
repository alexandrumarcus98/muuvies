import { z } from 'zod';

// --- Form validation schemas ---

export const loginFormSchema = z.object({
  username: z.string().trim().min(1, 'Username is required.'),
  password: z.string().min(1, 'Password is required.'),
  email: z.string().optional().default(''),
});
export type LoginFormValues = z.infer<typeof loginFormSchema>;

export function createRegisterFormSchema(inviteRequired: boolean) {
  return z.object({
    username: z.string().trim().min(1, 'Username is required.'),
    email: z.string().trim().email('Please enter a valid email address.'),
    password: z.string().min(8, 'Password must be at least 8 characters long.'),
    inviteCode: inviteRequired
      ? z.string().trim().min(1, 'Invite code is required.')
      : z.string().trim().optional().default(''),
  });
}
export type RegisterFormInput = {
  username: string;
  email: string;
  password: string;
  inviteCode?: string;
};

export const forgotFormSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.'),
});
export type ForgotFormValues = z.infer<typeof forgotFormSchema>;

export const resetFormSchema = z
  .object({
    password: z.string().min(8, 'Password must be at least 8 characters long.'),
    confirmPassword: z.string().min(1, 'Please confirm your password.'),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });
export type ResetFormInput = z.input<typeof resetFormSchema>;

export const resendVerificationFormSchema = z.object({
  email: z.string().trim().email('Please enter the email address associated with your account.'),
});
export type ResendVerificationFormValues = z.infer<typeof resendVerificationFormSchema>;

export const vaultPinFormSchema = z.object({
  pin: z.string().trim().min(1, 'Vault PIN is required.'),
});
export type VaultPinFormValues = z.infer<typeof vaultPinFormSchema>;

export const passkeyRegisterFormSchema = z.object({
  deviceName: z.string().trim().max(100, 'Device name is too long.').optional().default(''),
});
export type PasskeyRegisterFormInput = z.input<typeof passkeyRegisterFormSchema>;

// --- Runtime API response schemas (auth + vault) ---

export const authMeResponseSchema = z.object({
  authenticated: z.boolean(),
  username: z.string().optional(),
  email: z.string().optional(),
  role: z.string().optional(),
  vault_unlocked: z.boolean().optional(),
});

export const authConfigResponseSchema = z.object({
  allow_registration: z.boolean(),
  invite_required: z.boolean(),
  require_email_verification: z.boolean().optional().default(false),
  vault_timeout_minutes: z.number(),
});

export const authActionResponseSchema = z.object({
  status: z.string().optional(),
  username: z.string().optional(),
  email: z.string().optional(),
  role: z.string().optional(),
  vault_unlocked: z.boolean().optional(),
  message: z.string().optional(),
  detail: z.string().optional(),
  code: z.string().optional(),
});

export const passkeyOptionsResponseSchema = z.object({
  challenge_id: z.string().min(1),
  options: z.record(z.string(), z.unknown()),
});

export const vaultStatusResponseSchema = z.object({
  unlocked: z.boolean(),
  expires_in_seconds: z.number(),
  message: z.string().optional().default(''),
});

export const passkeyItemSchema = z.object({
  id: z.number(),
  device_name: z.string(),
  created_at: z.string(),
  last_used_at: z.string().nullable().optional(),
  sign_count: z.number().optional().default(0),
  transports: z.array(z.string()).optional(),
});

export const passkeyListResponseSchema = z.object({
  passkeys: z.array(passkeyItemSchema),
});

export function parseWithSchema<T>(schema: z.ZodType<T>, data: unknown, errorMessage: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new Error(errorMessage);
  }
  return result.data;
}
