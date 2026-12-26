import { writeFileSync } from 'node:fs';
import { createApp } from '../app.js';
import { openApiDocument } from '../lib/openapi.js';

createApp();
writeFileSync('openapi.json', `${JSON.stringify(openApiDocument(), null, 2)}\n`);
console.log('openapi.json written.');
