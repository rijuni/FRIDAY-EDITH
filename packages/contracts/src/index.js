/**
 * @friday-edith/contracts
 * Shared API contracts and data models across Node.js API, Web, and Python AI services.
 */

export const ServiceEndpoints = {
  API_PORT: 3000,
  WEB_PORT: 5173,
  FRIDAY_AI_PORT: 8001
};

export const AppRoutes = {
  BOOT: '/',
  LOGIN: '/login',
  FRIDAY: '/friday'
};

export const UserRoles = {
  USER: 'USER',
  DEVELOPER: 'DEVELOPER',
  ADMIN: 'ADMIN'
};

export const PolicyDecisions = {
  SAFE: 'SAFE',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  DENIED: 'DENIED'
};

export const InternalAuthHeaders = {
  SERVICE_TOKEN: 'X-Internal-Service-Token',
  USER_ID: 'X-User-Id',
  REQUEST_ID: 'X-Request-Id'
};
