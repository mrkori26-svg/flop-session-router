import type {DatabaseSync} from "node:sqlite";

/** The index is opened read-only by the service and remains private to the host. */
export function openContestAccountIndex(db: DatabaseSync) {
  const account = db.prepare("SELECT 1 FROM contest_accounts WHERE account = ? LIMIT 1");
  return {
    has(key: string) {
      return /^0x[0-9a-f]{64}$/.test(key) && account.get(Buffer.from(key.slice(2),"hex")) !== undefined;
    },
  };
}
