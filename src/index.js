#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './server.js';
import { resolveDataDir } from './persist.js';

const argDir = process.argv.indexOf('--data-dir');
const dataDir = argDir !== -1 ? process.argv[argDir + 1] : resolveDataDir();

const { server, store } = buildServer({ dataDir });
await server.connect(new StdioServerTransport());
console.error(`pixel-mcp ready: ${store.docs.size} document(s) loaded from ${dataDir}`);
