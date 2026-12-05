import { copyFileSync } from 'node:fs';

copyFileSync(new URL('../src/protocol.proto', import.meta.url), new URL('../dist/src/protocol.proto', import.meta.url));
copyFileSync(new URL('../contract/automation-curve.v1.schema.json', import.meta.url), new URL('../dist/src/automation/automation-curve.v1.schema.json', import.meta.url));
