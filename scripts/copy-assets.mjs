import { copyFileSync } from 'node:fs';

copyFileSync(new URL('../src/protocol.proto', import.meta.url), new URL('../dist/src/protocol.proto', import.meta.url));
