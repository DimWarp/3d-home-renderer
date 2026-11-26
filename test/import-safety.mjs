import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC = path.join(ROOT, 'src');
const DIST_ENTRY = pathToFileURL(path.join(ROOT, 'dist/index.js')).href;

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** 去掉注释，避免注释里提到 DOM 造成误判 */
const stripComments = src =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('import 零副作用：不抛错、不新增全局、导出类', async () => {
  const before = new Set(Object.getOwnPropertyNames(globalThis));
  const mod = await import(DIST_ENTRY);
  const added = Object.getOwnPropertyNames(globalThis).filter(k => !before.has(k));

  assert.deepEqual(added, [], `import 之后新增了全局：${added.join(', ')}`);
  assert.equal(typeof mod.HomeRenderer, 'function');
});

test('源码不触碰宿主环境（document / window / navigator / localStorage）', async () => {
  const files = await walk(SRC);
  assert.ok(files.length > 0, 'src 下没有找到 .ts 文件');

  const offenders = [];
  for (const f of files) {
    const code = stripComments(await readFile(f, 'utf8'));
    const hit = code.match(/\b(document|window|navigator|localStorage|sessionStorage)\b/);
    if (hit) offenders.push(`${path.relative(ROOT, f)}: ${hit[1]}`);
  }
  assert.deepEqual(offenders, [], `源码里出现了宿主环境引用：\n${offenders.join('\n')}`);
});

test('包元信息：零副作用声明 + three 精确锁定', async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));

  assert.equal(pkg.type, 'module');
  assert.equal(pkg.sideEffects, false, 'sideEffects 必须为 false，否则摇树失效');
  assert.match(pkg.peerDependencies.three, /^\d+\.\d+\.\d+$/, 'three 必须是精确版本，不能带 ^ 或 ~');
});

test('构造与释放：参数校验、幂等 dispose', async () => {
  const { HomeRenderer } = await import(DIST_ENTRY);

  assert.throws(() => new HomeRenderer(null), TypeError);

  // node 环境没有 canvas，这里只传一个占位对象验证"构造不发散"
  const r = new HomeRenderer({ canvas: {}, renderer: {} });
  assert.deepEqual(r.options, { units: 'm', up: 'y' });
  assert.equal(r.disposed, false);

  r.dispose();
  r.dispose(); // 幂等，不应抛错
  assert.equal(r.disposed, true);
});
