import { bucket, namelib } from 'buckyos';
import appMeta from '../../dapp_meta/app.json';

export const APP_ID = namelib.DID.fromStr(appMeta.did).toRawHostName();
const VAULT_BUCKET = 'secret_box';

export function vaultBucketId(userId: string): string {
  return bucket.userBucketId(APP_ID, userId, VAULT_BUCKET);
}
