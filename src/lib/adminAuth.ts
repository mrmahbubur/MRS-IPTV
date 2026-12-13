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

export async function getAdminAuthHeadersAsync(
  extra: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  const storedToken = getStoredAdminToken();
  if (storedToken) {
    headers['Authorization'] = `Bearer ${storedToken}`;
    return headers;
  }

  let firebaseToken = inMemoryFirebaseIdToken;
  if (typeof window !== 'undefined') {
    try {
      const authWithReady = auth as typeof auth & { authStateReady?: () => Promise<void> };
      if (typeof authWithReady.authStateReady === 'function') {
        await authWithReady.authStateReady().catch(() => {});
      }
      if (auth.currentUser) {
        firebaseToken = await auth.currentUser.getIdToken();
        inMemoryFirebaseIdToken = firebaseToken;
      }
    } catch {
      // Keep fallback inMemoryFirebaseIdToken if refresh fails
    }
  }

  if (firebaseToken) {
    headers['Authorization'] = `Bearer ${firebaseToken}`;
  }
  return headers;
}

