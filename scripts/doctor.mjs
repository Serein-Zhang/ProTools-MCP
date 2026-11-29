import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as util from 'node:util';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const keys = ['PT_MCP_PERMISSIONS', 'PT_MCP_EXPECTED_SESSION_PATH', 'PTSL_SERVER_ADDRESS',
  'PTSL_TIMEOUT_MS', 'PTSL_VERSION', 'PTSL_PROTO_PATH', 'PTSL_CATALOG_PATH'];
const dependencies = ['@grpc/grpc-js', '@grpc/proto-loader', '@modelcontextprotocol/sdk/client/index.js', 'zod'];
const buildFiles = ['index.js', 'config.js', 'ptsl.js', 'catalog.js', 'server.js', 'protocol.proto'];
const load = (root, name) => import(pathToFileURL(resolve(root, 'dist/src', name)).href);

function deadline(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('diagnostic timeout')), milliseconds);
  })]).finally(() => clearTimeout(timer));
}

async function listener(address, timeoutMs) {
  const endpoint = new URL(`tcp://${address}`);
  return new Promise((done) => {
    const hostname = endpoint.hostname === 'localhost' ? '127.0.0.1' : endpoint.hostname.replace(/^\[|\]$/g, '');
    const socket = connect({ host: hostname, port: Number(endpoint.port) });
    const finish = (available) => { socket.destroy(); done(available); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

async function mcp(root, env, timeoutMs) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/client/stdio.js'),
  ]);
  const client = new Client({ name: 'protools-mcp-control-doctor', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [resolve(root, 'dist/src/index.js')], cwd: root,
    env: { PATH: process.env.PATH ?? '', ...env, PT_MCP_PERMISSIONS: '' }, stderr: 'pipe' });
  // Do not forward server stderr: configuration errors can include private paths.
  transport.stderr?.on('data', () => {});
  try {
    await deadline(client.connect(transport), timeoutMs);
    const tools = await deadline(client.listTools(), timeoutMs);
    const status = await deadline(client.callTool({ name: 'get_server_status', arguments: {} }), timeoutMs);
    if (status.isError || !status.structuredContent) throw new Error('status unavailable');
    return { server: client.getServerVersion(), count: tools.tools.length, status: status.structuredContent };
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

async function host(root, config, timeoutMs) {
  const { PtslClient } = await load(root, 'ptsl.js');
  const gateway = new PtslClient({ ...config, timeoutMs });
  const read = async (command) => (await gateway.request(command)).body;
  try {
    const ready = await read('HostReadyCheck');
    if (ready.is_host_ready !== true) return { ready: false };
    let versionAvailable = false;
    try { await read('GetPTSLVersion'); versionAvailable = true; } catch { /* independently reported */ }
    // Two identity snapshots distinguish a stable saved session from a mid-query switch.
    const identity = async () => {
      const name = await read('GetSessionName');
      const path = await read('GetSessionPath');
      return { name: name.session_name, path: path.session_path?.path ?? path.session_path };
    };
    try {
      const before = await identity();
      const after = await identity();
      if (before.name !== after.name || before.path !== after.path) return { ready: true, versionAvailable, session: 'changed' };
      if (before.name === '' && (before.path === '' || before.path === undefined)) return { ready: true, versionAvailable, session: 'none' };
      if (typeof before.name === 'string' && before.name && typeof before.path === 'string' && before.path.endsWith('.ptx')) {
        return { ready: true, versionAvailable, session: config.expectedSessionPath && config.expectedSessionPath.normalize('NFC') !== before.path.normalize('NFC') ? 'restricted' : 'saved' };
      }
      return { ready: true, versionAvailable, session: 'unknown' };
    } catch { return { ready: true, versionAvailable, session: 'unknown' }; }
  } finally { gateway.close(); }
}

/** All report fields are allowlisted summaries; raw errors, env and session data never escape. */
export async function runDoctor({ root = projectRoot, env = process.env, offline = false,
  timeoutMs = 2500, nodeVersion = process.versions.node, adapters = {} } = {}) {
  const report = { schema_version: 1, mode: offline ? 'offline' : 'online', read_only: true,
    host_contacted: false, checks: [], ok: false };
  const add = (id, status, summary, action, details) => {
    report.checks.push({ id, status, summary, ...(action ? { action } : {}), ...(details ? { details } : {}) });
  };
  const modern = Number(nodeVersion.split('.')[0]) >= 24;
  add('node', modern ? 'ok' : 'error', modern ? 'Node.js 版本满足要求。' : '需要 Node.js 24 或更新版本。', modern ? undefined : '切换到 Node.js 24 后重试。', { version: nodeVersion });
  let pkg;
  try { pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')); }
  catch { add('project', 'error', '无法读取项目 package.json。', '在完整项目目录中运行 doctor。'); }
  const require = createRequire(resolve(root, 'package.json'));
  const missing = dependencies.filter(name => {
    try { (adapters.resolveDependency ?? require.resolve)(name); return false; } catch { return true; }
  });
  add('dependencies', missing.length ? 'error' : 'ok', missing.length ? '缺少运行依赖。' : '运行依赖可解析。', missing.length ? '运行 npm ci。' : undefined, { missing });
  const built = buildFiles.every(name => existsSync(resolve(root, 'dist/src', name)));
  add('build', built ? 'ok' : 'error', built ? '构建入口和协议文件齐全。' : '缺少构建文件。', built ? undefined : '运行 npm run build。');
  let effective = {};
  let envValid = true;
  const envFile = resolve(root, '.env.local');
  try {
    let local = {};
    if (existsSync(envFile)) {
      if (statSync(envFile).size > 64 * 1024 || !util.parseEnv) throw new Error('env unavailable');
      local = util.parseEnv(readFileSync(envFile, 'utf8'));
    }
    effective = Object.fromEntries(keys.flatMap(key => {
      const value = env[key] ?? local[key];
      return typeof value === 'string' ? [[key, value]] : [];
    }));
    const detected = resolve(root, '.local/ptsl-descriptor.json');
    if (!effective.PTSL_CATALOG_PATH && existsSync(detected)) effective.PTSL_CATALOG_PATH = detected;
    add('environment', 'ok', existsSync(envFile) ? '已读取 .env.local；现有环境变量优先。' : '未发现 .env.local；使用环境变量和默认值。', undefined,
      { local_file_present: existsSync(envFile), fixed_session_restriction: Boolean(effective.PT_MCP_EXPECTED_SESSION_PATH?.trim()) });
  } catch { envValid = false; add('environment', 'error', '无法安全读取 .env.local。', '检查文件可读性、大小和 Node.js 版本；诊断不显示文件内容。'); }
  let config;
  if (modern && !missing.length && built && envValid) {
    try {
      const validate = adapters.config ?? (async (root, effective) => {
        const [{ loadConfig, permissionNames }, { PtslClient }] = await Promise.all([load(root, 'config.js'), load(root, 'ptsl.js')]);
        const value = loadConfig({ PT_MCP_PERMISSIONS: permissionNames.join(','), ...effective });
        // Constructor validates the loopback address and proto without making a connection.
        const gateway = new PtslClient(value); gateway.close(); return value;
      });
      config = await validate(root, effective);
      add('config', 'ok', '配置、loopback 地址与协议结构有效。', undefined, { configured_write_categories: config.permissions.length,
        diagnostic_write_categories: 0, configured_timeout_ms: config.timeoutMs, diagnostic_timeout_ms: timeoutMs });
    } catch { add('config', 'error', '配置校验失败。', '检查 PT_MCP_PERMISSIONS、PTSL_VERSION、超时、loopback 地址和自定义绝对路径；参考 .env.example。'); }
  } else add('config', 'skipped', '先解决 Node.js、依赖、构建或环境问题。');
  let catalogValid = true;
  if (config?.catalogPath || effective.PTSL_CATALOG_PATH) {
    if (config) {
      try {
        const check = adapters.catalog ?? (async (root, path) => {
          const { PtslCatalog } = await load(root, 'catalog.js'); return PtslCatalog.load(path).search('', 1).total;
        });
        const count = await check(root, config.catalogPath);
        add('catalog', 'ok', '命令目录格式有效；目录存在不代表宿主授权或已实测。', undefined, { commands: count });
      } catch { catalogValid = false; add('catalog', 'error', '已配置的命令目录缺失或无效。', '用 scripts/discover-ptsl.py 重新生成目录，或修正 PTSL_CATALOG_PATH。'); }
    } else add('catalog', 'skipped', '配置尚未验证，暂不加载目录。');
  } else add('catalog', 'warning', '未配置命令目录；通用命令发现与调用不可用。', '运行 python3 scripts/discover-ptsl.py；该 Python 环境需要 protobuf。');
  if (config && catalogValid) {
    try {
      const result = await (adapters.mcp ?? mcp)(root, { ...effective, PT_MCP_PERMISSIONS: '', PTSL_TIMEOUT_MS: String(timeoutMs) }, timeoutMs);
      if (result.server?.name !== pkg?.name || result.server?.version !== pkg?.version || result.count < 1 ||
          !Array.isArray(result.status.permissions) || result.status.permissions.length) throw new Error('identity mismatch');
      add('mcp', 'ok', 'MCP 握手、工具发现和服务器状态通过；仅代表本地服务，不证明 Pro Tools 已连接。', undefined,
        { name: pkg.name, version: pkg.version, tool_count: result.count, read_only: true });
    } catch { add('mcp', 'error', 'MCP 启动、握手或只读状态检查失败。', '运行 npm run build 后重试；检查自定义协议与目录配置。'); }
  } else add('mcp', 'skipped', '先解决本地启动条件。');
  if (offline) {
    add('listener', 'skipped', '离线模式：未连接 PTSL 端口。');
    add('ptsl', 'skipped', '离线模式：未向 Pro Tools 发送请求。');
    add('session', 'skipped', '离线模式：未查询工程。');
  } else if (!config) {
    for (const id of ['listener', 'ptsl', 'session']) add(id, 'skipped', '配置无效或启动条件不足，未联系宿主。');
  } else {
    report.host_contacted = true;
    let listening = false;
    try { listening = await (adapters.listener ?? listener)(config.address, timeoutMs); } catch { /* no raw error */ }
    add('listener', listening ? 'ok' : 'error', listening ? 'loopback 端口可连接；尚不证明它是 Pro Tools。' : '无法连接配置的 loopback 端口。', listening ? undefined : '打开支持 PTSL 的 Pro Tools，并检查 PTSL_SERVER_ADDRESS。');
    if (!listening) {
      add('ptsl', 'skipped', '端口未连通，未发送 PTSL 请求。'); add('session', 'skipped', '尚未查询工程。');
    } else {
      try {
        const result = await (adapters.host ?? host)(root, config, timeoutMs);
        add('ptsl', result.ready ? 'ok' : 'warning', result.ready ? 'PTSL 注册及 HostReadyCheck 成功。' : 'PTSL 已响应，但宿主尚未就绪。',
          result.ready ? undefined : '检查 Pro Tools 是否仍在启动、打开工程或等待对话框。');
        if (result.ready) {
          add('ptsl_version', result.versionAvailable ? 'ok' : 'warning', result.versionAvailable ? 'GetPTSLVersion 查询成功。' : '宿主版本查询未成功；未推断兼容性。');
          const messages = { saved: '检测到稳定的已保存工程；名称和路径已省略。', none: '宿主就绪，当前没有打开的已保存工程。',
            changed: '查询期间工程发生变化；无法确认稳定状态。', restricted: '当前工程不符合本地固定路径限制。', unknown: '未能确认工程状态；可能未保存、宿主拒绝查询或响应不完整。' };
          const state = Object.hasOwn(messages, result.session) ? result.session : 'unknown';
          add('session', state === 'saved' ? 'ok' : state === 'restricted' ? 'error' : 'warning', messages[state],
            state === 'restricted' ? '检查 PT_MCP_EXPECTED_SESSION_PATH；诊断不会更改该限制。' : undefined, { state });
        } else add('session', 'skipped', '宿主尚未就绪，未查询工程。');
      } catch {
        add('ptsl', 'error', '端口可连接，但 PTSL 注册或宿主查询失败。', '确认监听者是 Pro Tools；核对宿主版本、PTSL_VERSION 和自定义协议。');
        add('session', 'skipped', 'PTSL 未通过，不能推断工程状态。');
      }
    }
  }
  report.ok = !report.checks.some(check => check.status === 'error');
  return report;
}

export function formatReport(report) {
  const labels = { ok: '通过', warning: '提示', error: '失败', skipped: '跳过' };
  return [`Pro Tools MCP Control 诊断（${report.mode === 'offline' ? '离线，不联系宿主' : '在线，只读'}）`,
    ...report.checks.flatMap(check => [`[${labels[check.status]}] ${check.id}: ${check.summary}`,
      ...(check.id === 'mcp' && check.details ? [`  工具数：${check.details.tool_count}`] : []),
      ...(check.action ? [`  建议：${check.action}`] : [])]),
    report.ok ? '诊断完成；提示项不代表全部功能已验证。' : '诊断发现需要处理的问题。'].join('\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: npm run doctor -- [--offline] [--json]\n--offline 不连接 PTSL；仍检查本地 MCP 握手。\n--json 脚本只输出 JSON；使用 npm run --silent doctor -- --json 可省略 npm 标题。\n报告不包含工程名称、路径或原始环境值。\n退出码: 0 无失败，1 需修复，2 参数错误。');
  } else if (args.some(arg => !['--offline', '--json'].includes(arg))) {
    const result = { error: '不支持的参数。用法: npm run doctor -- [--offline] [--json]' };
    console.log(args.includes('--json') ? JSON.stringify(result) : result.error); process.exitCode = 2;
  } else {
    try {
      const report = await runDoctor({ offline: args.includes('--offline') });
      console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
      process.exitCode = report.ok ? 0 : 1;
    } catch {
      console.log(args.includes('--json') ? JSON.stringify({ error: '诊断未能完成；未输出原始错误以保护本地信息。' }) : '诊断未能完成，请检查项目文件和 Node.js 环境。');
      process.exitCode = 1;
    }
  }
}
