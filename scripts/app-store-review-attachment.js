// Upload a file to an iOS version's (ASC_VERSION, default 1.0) App Review Information → Attachment, or list existing ones.
//
//   node scripts/app-store-review-attachment.js                   # list attachments
//   node scripts/app-store-review-attachment.js file1.jpg file2.jpg
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const keyId = '2QG9Y44GS8';
const issuerId = '3e1fe9c5-32ef-471c-b063-3da2341ba457';
const appId = '6832145033';
const keyPath = process.env.ASC_PRIVATE_KEY_PATH || path.resolve(__dirname, '../.local-credentials/AuthKey_' + keyId + '.p8');

function makeToken() {
  fs.chmodSync(keyPath, 0o600);
  const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath));
  const now = Math.floor(Date.now() / 1000);
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const input = enc({ alg: 'ES256', kid: keyId, typ: 'JWT' }) + '.' + enc({ iss: issuerId, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  return input + '.' + crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}
const token = makeToken();

async function api(method, resource, body) {
  const response = await fetch('https://api.appstoreconnect.apple.com/v1/' + resource, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify({ data: body }) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(`${method} ${resource} → HTTP ${response.status}: ${(json.errors || []).map((e) => e.detail || e.title).join('; ')}`);
  return json;
}

async function main() {
  const versions = await api('GET', `apps/${appId}/appStoreVersions?filter[platform]=IOS&filter[versionString]=${process.env.ASC_VERSION || '1.0'}`);
  const version = versions.data[0];
  const detail = (await api('GET', `appStoreVersions/${version.id}/appStoreReviewDetail`)).data;

  const files = process.argv.slice(2);
  if (files.length > 1) throw new Error('Apple allows only one review attachment; combine files (e.g. into a PDF) first.');
  if (files.length) {
    // Apple keeps a single attachment: remove the existing one before uploading its replacement.
    const existing = await api('GET', `appStoreReviewDetails/${detail.id}/appStoreReviewAttachments`);
    for (const a of existing.data || []) {
      await api('DELETE', `appStoreReviewAttachments/${a.id}`);
      console.log(`Removed previous attachment ${a.attributes.fileName}`);
    }
  }

  for (const file of files) {
    const bytes = fs.readFileSync(file);
    const fileName = path.basename(file);
    const reserved = (await api('POST', 'appStoreReviewAttachments', {
      type: 'appStoreReviewAttachments',
      attributes: { fileName, fileSize: bytes.length },
      relationships: { appStoreReviewDetail: { data: { type: 'appStoreReviewDetails', id: detail.id } } },
    })).data;
    for (const op of reserved.attributes.uploadOperations) {
      const headers = Object.fromEntries((op.requestHeaders || []).map((h) => [h.name, h.value]));
      const res = await fetch(op.url, { method: op.method, headers, body: bytes.subarray(op.offset, op.offset + op.length) });
      if (!res.ok) throw new Error(`Upload chunk failed for ${fileName}: HTTP ${res.status}`);
    }
    await api('PATCH', `appStoreReviewAttachments/${reserved.id}`, {
      type: 'appStoreReviewAttachments',
      id: reserved.id,
      attributes: { uploaded: true, sourceFileChecksum: crypto.createHash('md5').update(bytes).digest('hex') },
    });
    console.log(`Uploaded ${fileName}`);
  }

  const list = await api('GET', `appStoreReviewDetails/${detail.id}/appStoreReviewAttachments`);
  for (const a of list.data || []) console.log(`Attachment: ${a.attributes.fileName} — ${a.attributes.assetDeliveryState?.state}`);
  if (!(list.data || []).length) console.log('No attachments.');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
