// PTSL 连接契约：本仓 src/ptsl.ts、src/config.ts、src/commands.ts 与 contract/ptsl-contract.json 一致。
// Stream Deck 插件那份实现在另一个工程里，由那边自己的契约测试检查。只读源码文本，不连接 Pro Tools。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const root = new URL(import.meta.url.includes('/dist/') ? '../../' : '../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const contract = JSON.parse(read('contract/ptsl-contract.json'));
const product = (expr: string) => expr.replaceAll('_', '').split('*').reduce((value, part) => value * Number(part.trim()), 1);

test('address and gRPC channel options follow the contract', () => {
  const ptsl = read('src/ptsl.ts'), config = read('src/config.ts');
  assert.ok(ptsl.includes(`options.address ?? '${contract.address}'`));
  assert.ok(config.includes(`env.PTSL_SERVER_ADDRESS ?? '${contract.address}'`));
  const block = /grpc\.credentials\.createInsecure\(\), \{([^}]*)\}/.exec(ptsl)?.[1];
  assert.ok(block, 'gRPC client construction not found');
  const options = Object.fromEntries([...block.matchAll(/'([\w.]+)': ([\d *_]+)/g)].map(m => [m[1]!, product(m[2]!)]));
  assert.deepEqual(options, contract.channelOptions);
});

test('request version defaults follow the contract', () => {
  const { year, minor, revision } = contract.requestVersion;
  assert.ok(read('src/ptsl.ts').includes(`options.version ?? { year: ${year}, minor: ${minor}, revision: ${revision} }`));
  assert.ok(read('src/config.ts').includes(`env.PTSL_VERSION ?? '${year}.${minor}.${revision}'`));
});

test('timeout and connection registration follow the contract', () => {
  assert.ok(read('src/config.ts').includes(`env.PTSL_TIMEOUT_MS ?? ${contract.timeoutsMs.mcp}`));
  const reg = contract.registration;
  assert.ok(read('src/ptsl.ts').includes(`this.invoke(current, ${reg.commandId}, 'RegisterConnection', {\n        company_name: '${reg.mcp.company_name}', application_name: '${reg.mcp.application_name}',`));
});

test('hard-coded command IDs follow the contract', () => {
  const commands = [...read('src/commands.ts').matchAll(/(\w+): \{ id: (\d+)/g)];
  assert.ok(commands.length);
  for (const [, name, id] of commands) assert.equal(Number(id), contract.commandIds[name!], name);
});

test('contract command IDs match locally extracted descriptors when present', t => {
  const local = new URL('.local/', root);
  const files = existsSync(local) ? readdirSync(local).filter(f => /^ptsl-descriptor.*\.json$/.test(f)) : [];
  if (!files.length) { t.skip('no local PTSL descriptor (.local is not in git)'); return; }
  for (const file of files) {
    const byName = Object.fromEntries(JSON.parse(readFileSync(new URL(file, local), 'utf8')).commands.map((c: { name: string; id: number }) => [c.name, c.id]));
    for (const [name, id] of Object.entries(contract.commandIds)) assert.equal(byName[name], id, `${file}: ${name}`);
  }
});
