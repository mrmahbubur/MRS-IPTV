import { onIdTokenChanged } from 'firebase/auth';
import { auth } from './firebase';

export const ADMIN_TOKEN_STORAGE_KEY = 'mrs_admin_token';

let inMemoryFirebaseIdToken = '';

if (typeof window !== 'undefined') {
  onIdTokenChanged(auth, async (user) => {
    if (!user) {
      inMemoryFirebaseIdToken = '';
      return;
    }
    try {
      inMemoryFirebaseIdToken = await user.getIdToken();
    } catch {
      inMemoryFirebaseIdToken = '';
    }
  });
}

export function getStoredAdminToken(): string {
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function getAdminAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const token = getStoredAdminToken() || inMemoryFirebaseIdToken;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

