export const PRIVACY_POLICY_ROUTE = '/ref/policy' as const;
export const TERMS_OF_SERVICE_ROUTE = '/ref/terms' as const;
export const LEGAL_CONTACT_EMAIL = 'agista.albar1@gmail.com' as const;
export const LEGAL_PRODUCT_NAME = 'CKA Simulator' as const;

export const LEGAL_LINKS = [
  { href: PRIVACY_POLICY_ROUTE, label: 'Privacy Policy', testId: 'legal-link-privacy' },
  { href: TERMS_OF_SERVICE_ROUTE, label: 'Terms of Service', testId: 'legal-link-terms' },
] as const;

export function isLegalRoute(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return normalized === PRIVACY_POLICY_ROUTE || normalized === TERMS_OF_SERVICE_ROUTE;
}
