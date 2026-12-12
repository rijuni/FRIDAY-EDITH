import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { authLimiter } from '../../middleware/rateLimit.js';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import * as authController from '../../controllers/auth.controller.js';
import * as providerKeyController from '../../controllers/providerKey.controller.js';

export const authRouter = Router();

const registerSchema = {
  body: z
    .object({
      email: z.string().email(),
      password: z.string().min(8, 'Password must be at least 8 characters long'),
      name: z.string().trim().min(2, 'Name must be at least 2 characters')
    })
    .strict()
};

const loginSchema = {
  body: z
    .object({
      email: z.string().email(),
      password: z.string().min(1, 'Password is required')
    })
    .strict()
};

const refreshSchema = {
  body: z
    .object({
      refreshToken: z.string().min(1).optional()
    })
    .strict()
    .optional()
};

const assignRoleSchema = {
  params: z.object({
    id: z.string().min(1)
  }),
  body: z
    .object({
      role: z.enum(['USER', 'DEVELOPER', 'ADMIN'])
    })
    .strict()
};

const updateProfileSchema = {
  body: z
    .object({
      name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80)
    })
    .strict()
};

authRouter.post('/register', authLimiter, validate(registerSchema), authController.register);
authRouter.post('/login', authLimiter, validate(loginSchema), authController.login);
authRouter.post('/refresh', authLimiter, validate(refreshSchema), authController.refresh);
authRouter.post('/logout', authController.logout);
authRouter.get('/me', authenticate, authController.getMe);
authRouter.patch('/me', authenticate, validate(updateProfileSchema), authController.updateMe);
authRouter.post('/sessions/revoke-others', authenticate, authController.revokeOtherSessions);
authRouter.patch(
  '/users/:id/role',
  authenticate,
  authorize('ADMIN'),
  validate(assignRoleSchema),
  authController.assignRole
);

const setProviderKeySchema = {
  body: z
    .object({
      provider: z.enum(['anthropic', 'gemini', 'openai', 'custom']),
      apiKey: z.string().trim().min(8).max(500),
      isDefault: z.boolean().optional().default(false)
    })
    .strict()
};

const deleteProviderKeySchema = {
  params: z.object({
    provider: z.enum(['anthropic', 'gemini', 'openai', 'custom'])
  })
};

const validateProviderKeySchema = {
  body: z
    .object({
      provider: z.enum(['anthropic', 'gemini', 'openai', 'custom']),
      apiKey: z.string().trim().min(8).max(500).optional()
    })
    .strict()
};

authRouter.get('/provider-keys', authenticate, providerKeyController.listKeys);
authRouter.post('/provider-keys', authenticate, validate(setProviderKeySchema), providerKeyController.setKey);
authRouter.post('/provider-keys/validate', authenticate, validate(validateProviderKeySchema), providerKeyController.validateKey);
authRouter.patch(
  '/provider-keys/:provider/default',
  authenticate,
  validate(deleteProviderKeySchema),
  providerKeyController.setDefault
);
authRouter.delete(
  '/provider-keys/:provider',
  authenticate,
  validate(deleteProviderKeySchema),
  providerKeyController.deleteKey
);


