/**
 * 瀏覽器本地儲存單一擁有者（Single Data Owner）
 * 集中管理所有 localStorage / sessionStorage 讀寫，並於無痕模式或 SSR/測試受限環境下安全降級。
 */

function resolveLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // 儲存受限或無痕模式
  }
  return null;
}

function resolveSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof sessionStorage !== 'undefined') {
      return sessionStorage;
    }
  } catch {
    // 儲存受限或無痕模式
  }
  return null;
}

export function readLocalStorage(key: string): string | null {
  const storage = resolveLocalStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeLocalStorage(key: string, value: string): void {
  const storage = resolveLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // 儲存受限或容量上限時安全略過
  }
}

export function removeLocalStorage(key: string): void {
  const storage = resolveLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // 儲存受限時安全略過
  }
}

export function readSessionStorage(key: string): string | null {
  const storage = resolveSessionStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSessionStorage(key: string, value: string): void {
  const storage = resolveSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // 儲存受限或容量上限時安全略過
  }
}

export function removeSessionStorage(key: string): void {
  const storage = resolveSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // 儲存受限時安全略過
  }
}
