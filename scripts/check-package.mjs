import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'));
const directory = await mkdtemp(path.join(tmpdir(), 'filetype-consumer-'));
const require = createRequire(import.meta.url);

function npm(args, cwd) {
  if (process.env.npm_execpath) {
    return execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: 'utf8' });
  }
  // The direct script entry also works outside an npm lifecycle.
  if (process.platform === 'win32') {
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    return execFileSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8' });
  }
  return execFileSync('npm', args, { cwd, encoding: 'utf8' });
}

try {
  const report = JSON.parse(npm(['pack', '--pack-destination', directory, '--json', '--loglevel=error'], repositoryRoot));
  const packed = Array.isArray(report) ? report[0] : report[packageJson.name] ?? report;
  if (packed.name !== packageJson.name || packed.version !== packageJson.version) {
    throw new Error(`Unexpected package: ${packed.name}@${packed.version}`);
  }
  const files = packed.files.map(file => file.path);
  const metadata = ['LICENSE', 'README.md', 'README.zh-CN.md', 'package.json'];
  const unexpected = files.filter(file => !metadata.includes(file) && !file.startsWith('dist/'));
  const missing = [...metadata, 'dist/index.js', 'dist/index.d.ts'].filter(file => !files.includes(file));
  if (unexpected.length || missing.length) throw new Error(`Unexpected files: ${unexpected}. Missing files: ${missing}.`);

  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + packed.filename], directory);
  const consumer = `import Parser, { detect, detectFile, getFormatByExtension } from ${JSON.stringify(packed.name)};
const data = new Uint8Array([37, 80, 68, 70, 45]);
if (detect(data).type !== 'pdf' || new Parser().detect(data).type !== 'pdf') throw new Error('Buffer API');
if ((await detectFile('sample.pdf')).type !== 'pdf') throw new Error('File API');
if (getFormatByExtension('.DOCX')?.type !== 'docx') throw new Error('Extension API');
`;
  await writeFile(path.join(directory, 'consumer.mts'), consumer);
  await writeFile(path.join(directory, 'sample.pdf'), '%PDF-1.7');
  await writeFile(path.join(directory, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, skipLibCheck: false, types: [], lib: ['ES2022'], target: 'ES2022', module: 'NodeNext' },
    files: ['consumer.mts'],
  }));
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', '.'], { cwd: directory, stdio: 'inherit' });
  execFileSync(process.execPath, ['consumer.mjs'], { cwd: directory, stdio: 'inherit' });
  console.log(`Verified ${packed.name}@${packed.version}: ${files.length} files, strict TypeScript and installed ESM APIs.`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
