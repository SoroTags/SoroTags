const fs = require('node:fs');

const file = 'docs/api-collections/Stellar-Tags-API.postman_collection.json';
const collection = JSON.parse(fs.readFileSync(file, 'utf8'));

for (const item of collection.item || []) {
  if (!item.request) continue;
  if (!Array.isArray(item.response) || item.response.length === 0) {
    throw new Error(`Postman request "${item.name}" has no example responses`);
  }
  const success = item.response.some((response) => response.code >= 200 && response.code < 300);
  if (!success) {
    throw new Error(`Postman request "${item.name}" has no success example`);
  }
}

console.log(`Validated ${collection.item.length} Postman collection requests`);
