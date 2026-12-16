import type { Firestore } from 'firebase-admin/firestore';
import type { McpOauthIdentity } from '../lib/mcpOauth.js';

const TRANSACTIONS = 'mcpOauthTransactions';
const CODES = 'mcpOauthCodes';
const GRANTS = 'mcpOauthGrants';
const ACCESS_TOKENS = 'mcpOauthAccessTokens';
const REFRESH_TOKENS = 'mcpOauthRefreshTokens';
const MAX_ACCESS_HASHES = 24;

export interface McpOauthTransaction {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  clientState: string;
  codeVerifier: string;
  expiresAt: string;
}

export interface McpOauthCode extends McpOauthIdentity {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: string;
}

export interface McpOauthGrant extends McpOauthIdentity {
  id: string;
  clientId: string;
  refreshTokenHash: string;
  refreshExpiresAt: string;
  revoked: boolean;
  accessTokenHashes: string[];
}

export interface McpOauthAccessTokenRecord {
  grantId: string;
  expiresAt: string;
}

export interface McpOauthStore {
  saveTransaction(state: string, record: McpOauthTransaction): Promise<void>;
  claimTransaction(state: string, nowIso: string): Promise<McpOauthTransaction | null>;
  saveCode(codeHash: string, record: McpOauthCode): Promise<void>;
  claimCode(codeHash: string, nowIso: string): Promise<McpOauthCode | null>;
  saveGrant(grant: McpOauthGrant, accessTokenHash: string, accessExpiresAt: string): Promise<void>;
  addAccessToken(
    grantId: string,
    accessTokenHash: string,
    accessExpiresAt: string,
    nowIso: string,
  ): Promise<boolean>;
  readAccessToken(accessTokenHash: string): Promise<McpOauthAccessTokenRecord | null>;
  deleteAccessToken(accessTokenHash: string): Promise<void>;
  readGrant(grantId: string): Promise<McpOauthGrant | null>;
  findGrantIdByRefreshHash(refreshTokenHash: string): Promise<string | null>;
  revokeGrant(grantId: string): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(data: Record<string, unknown>, key: string): string | null {
  const value = data[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNullableString(data: Record<string, unknown>, key: string): string | null | undefined {
  const value = data[key];
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return value.length > 0 ? value : null;
  }
  return undefined;
}

function readBoolean(data: Record<string, unknown>, key: string): boolean | null {
  const value = data[key];
  return typeof value === 'boolean' ? value : null;
}

function readStringList(data: Record<string, unknown>, key: string): string[] | null {
  const value = data[key];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    return null;
  }
  return value;
}

function parseIdentity(data: Record<string, unknown>): McpOauthIdentity | null {
  const workosUserId = readString(data, 'workosUserId');
  const email = readNullableString(data, 'email');
  const emailVerified = readBoolean(data, 'emailVerified');
  if (!workosUserId || email === undefined || emailVerified === null) {
    return null;
  }
  return { workosUserId, email, emailVerified };
}

function parseTransaction(data: Record<string, unknown>): McpOauthTransaction | null {
  const clientId = readString(data, 'clientId');
  const redirectUri = readString(data, 'redirectUri');
  const codeChallenge = readString(data, 'codeChallenge');
  const clientState = readString(data, 'clientState');
  const codeVerifier = readString(data, 'codeVerifier');
  const expiresAt = readString(data, 'expiresAt');
  if (!clientId || !redirectUri || !codeChallenge || !clientState || !codeVerifier || !expiresAt) {
    return null;
  }
  return { clientId, redirectUri, codeChallenge, clientState, codeVerifier, expiresAt };
}

function parseCode(data: Record<string, unknown>): McpOauthCode | null {
  const identity = parseIdentity(data);
  const clientId = readString(data, 'clientId');
  const redirectUri = readString(data, 'redirectUri');
  const codeChallenge = readString(data, 'codeChallenge');
  const expiresAt = readString(data, 'expiresAt');
  if (!identity || !clientId || !redirectUri || !codeChallenge || !expiresAt) {
    return null;
  }
  return { ...identity, clientId, redirectUri, codeChallenge, expiresAt };
}

function parseGrant(id: string, data: Record<string, unknown>): McpOauthGrant | null {
  const identity = parseIdentity(data);
  const clientId = readString(data, 'clientId');
  const refreshTokenHash = readString(data, 'refreshTokenHash');
  const refreshExpiresAt = readString(data, 'refreshExpiresAt');
  const revoked = readBoolean(data, 'revoked');
  const accessTokenHashes = readStringList(data, 'accessTokenHashes');
  if (
    !identity ||
    !clientId ||
    !refreshTokenHash ||
    !refreshExpiresAt ||
    revoked === null ||
    !accessTokenHashes
  ) {
    return null;
  }
  return {
    ...identity,
    id,
    clientId,
    refreshTokenHash,
    refreshExpiresAt,
    revoked,
    accessTokenHashes,
  };
}

function parseAccess(data: Record<string, unknown>): McpOauthAccessTokenRecord | null {
  const grantId = readString(data, 'grantId');
  const expiresAt = readString(data, 'expiresAt');
  if (!grantId || !expiresAt) {
    return null;
  }
  return { grantId, expiresAt };
}

export function createMemoryMcpOauthStore(): McpOauthStore {
  const transactions = new Map<string, McpOauthTransaction>();
  const codes = new Map<string, McpOauthCode>();
  const grants = new Map<string, McpOauthGrant>();
  const accessTokens = new Map<string, McpOauthAccessTokenRecord>();
  const refreshTokens = new Map<string, string>();

  return {
    async saveTransaction(state, record) {
      transactions.set(state, record);
    },
    async claimTransaction(state, nowIso) {
      const record = transactions.get(state);
      if (!record) {
        return null;
      }
      transactions.delete(state);
      if (record.expiresAt <= nowIso) {
        return null;
      }
      return record;
    },
    async saveCode(codeHash, record) {
      codes.set(codeHash, record);
    },
    async claimCode(codeHash, nowIso) {
      const record = codes.get(codeHash);
      if (!record) {
        return null;
      }
      codes.delete(codeHash);
      if (record.expiresAt <= nowIso) {
        return null;
      }
      return record;
    },
    async saveGrant(grant, accessTokenHash, accessExpiresAt) {
      grants.set(grant.id, {
        ...grant,
        accessTokenHashes: [accessTokenHash],
      });
      accessTokens.set(accessTokenHash, { grantId: grant.id, expiresAt: accessExpiresAt });
      refreshTokens.set(grant.refreshTokenHash, grant.id);
    },
    async addAccessToken(grantId, accessTokenHash, accessExpiresAt, nowIso) {
      const grant = grants.get(grantId);
      if (!grant || grant.revoked || grant.refreshExpiresAt <= nowIso) {
        return false;
      }
      const hashes = [...grant.accessTokenHashes, accessTokenHash].slice(-MAX_ACCESS_HASHES);
      grants.set(grantId, { ...grant, accessTokenHashes: hashes });
      accessTokens.set(accessTokenHash, { grantId, expiresAt: accessExpiresAt });
      return true;
    },
    async readAccessToken(accessTokenHash) {
      return accessTokens.get(accessTokenHash) ?? null;
    },
    async deleteAccessToken(accessTokenHash) {
      accessTokens.delete(accessTokenHash);
    },
    async readGrant(grantId) {
      return grants.get(grantId) ?? null;
    },
    async findGrantIdByRefreshHash(refreshTokenHash) {
      return refreshTokens.get(refreshTokenHash) ?? null;
    },
    async revokeGrant(grantId) {
      const grant = grants.get(grantId);
      if (!grant) {
        return;
      }
      grants.set(grantId, { ...grant, revoked: true, accessTokenHashes: [] });
      refreshTokens.delete(grant.refreshTokenHash);
      for (const hash of grant.accessTokenHashes) {
        accessTokens.delete(hash);
      }
    },
  };
}

export function lazyMcpOauthStore(factory: () => McpOauthStore): McpOauthStore {
  let inner: McpOauthStore | null = null;
  const getStore = (): McpOauthStore => {
    if (inner === null) {
      inner = factory();
    }
    return inner;
  };
  return {
    saveTransaction: (state, record) => getStore().saveTransaction(state, record),
    claimTransaction: (state, nowIso) => getStore().claimTransaction(state, nowIso),
    saveCode: (codeHash, record) => getStore().saveCode(codeHash, record),
    claimCode: (codeHash, nowIso) => getStore().claimCode(codeHash, nowIso),
    saveGrant: (grant, accessTokenHash, accessExpiresAt) =>
      getStore().saveGrant(grant, accessTokenHash, accessExpiresAt),
    addAccessToken: (grantId, accessTokenHash, accessExpiresAt, nowIso) =>
      getStore().addAccessToken(grantId, accessTokenHash, accessExpiresAt, nowIso),
    readAccessToken: (accessTokenHash) => getStore().readAccessToken(accessTokenHash),
    deleteAccessToken: (accessTokenHash) => getStore().deleteAccessToken(accessTokenHash),
    readGrant: (grantId) => getStore().readGrant(grantId),
    findGrantIdByRefreshHash: (refreshTokenHash) =>
      getStore().findGrantIdByRefreshHash(refreshTokenHash),
    revokeGrant: (grantId) => getStore().revokeGrant(grantId),
  };
}

export function createFirestoreMcpOauthStore(db: Firestore): McpOauthStore {
  return {
    async saveTransaction(state, record) {
      await db.collection(TRANSACTIONS).doc(state).set(record);
    },
    async claimTransaction(state, nowIso) {
      const ref = db.collection(TRANSACTIONS).doc(state);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          return null;
        }
        const data = snap.data();
        tx.delete(ref);
        if (!isRecord(data)) {
          return null;
        }
        const record = parseTransaction(data);
        if (!record || record.expiresAt <= nowIso) {
          return null;
        }
        return record;
      });
    },
    async saveCode(codeHash, record) {
      await db.collection(CODES).doc(codeHash).set(record);
    },
    async claimCode(codeHash, nowIso) {
      const ref = db.collection(CODES).doc(codeHash);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          return null;
        }
        const data = snap.data();
        tx.delete(ref);
        if (!isRecord(data)) {
          return null;
        }
        const record = parseCode(data);
        if (!record || record.expiresAt <= nowIso) {
          return null;
        }
        return record;
      });
    },
    async saveGrant(grant, accessTokenHash, accessExpiresAt) {
      const batch = db.batch();
      batch.set(db.collection(GRANTS).doc(grant.id), {
        ...grant,
        accessTokenHashes: [accessTokenHash],
      });
      batch.set(db.collection(ACCESS_TOKENS).doc(accessTokenHash), {
        grantId: grant.id,
        expiresAt: accessExpiresAt,
      });
      batch.set(db.collection(REFRESH_TOKENS).doc(grant.refreshTokenHash), {
        grantId: grant.id,
      });
      await batch.commit();
    },
    async addAccessToken(grantId, accessTokenHash, accessExpiresAt, nowIso) {
      const grantRef = db.collection(GRANTS).doc(grantId);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(grantRef);
        if (!snap.exists) {
          return false;
        }
        const data = snap.data();
        if (!isRecord(data)) {
          return false;
        }
        const grant = parseGrant(grantId, data);
        if (!grant || grant.revoked || grant.refreshExpiresAt <= nowIso) {
          return false;
        }
        const hashes = [...grant.accessTokenHashes, accessTokenHash].slice(-MAX_ACCESS_HASHES);
        tx.update(grantRef, { accessTokenHashes: hashes });
        tx.set(db.collection(ACCESS_TOKENS).doc(accessTokenHash), {
          grantId,
          expiresAt: accessExpiresAt,
        });
        return true;
      });
    },
    async readAccessToken(accessTokenHash) {
      const snap = await db.collection(ACCESS_TOKENS).doc(accessTokenHash).get();
      if (!snap.exists) {
        return null;
      }
      const data = snap.data();
      if (!isRecord(data)) {
        return null;
      }
      return parseAccess(data);
    },
    async deleteAccessToken(accessTokenHash) {
      await db.collection(ACCESS_TOKENS).doc(accessTokenHash).delete();
    },
    async readGrant(grantId) {
      const snap = await db.collection(GRANTS).doc(grantId).get();
      if (!snap.exists) {
        return null;
      }
      const data = snap.data();
      if (!isRecord(data)) {
        return null;
      }
      return parseGrant(grantId, data);
    },
    async findGrantIdByRefreshHash(refreshTokenHash) {
      const snap = await db.collection(REFRESH_TOKENS).doc(refreshTokenHash).get();
      if (!snap.exists) {
        return null;
      }
      const data = snap.data();
      if (!isRecord(data)) {
        return null;
      }
      return readString(data, 'grantId');
    },
    async revokeGrant(grantId) {
      const grantRef = db.collection(GRANTS).doc(grantId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(grantRef);
        if (!snap.exists) {
          return;
        }
        const data = snap.data();
        if (!isRecord(data)) {
          tx.delete(grantRef);
          return;
        }
        const grant = parseGrant(grantId, data);
        if (!grant) {
          tx.delete(grantRef);
          return;
        }
        tx.set(grantRef, { ...grant, revoked: true, accessTokenHashes: [] });
        tx.delete(db.collection(REFRESH_TOKENS).doc(grant.refreshTokenHash));
        for (const hash of grant.accessTokenHashes) {
          tx.delete(db.collection(ACCESS_TOKENS).doc(hash));
        }
      });
    },
  };
}
