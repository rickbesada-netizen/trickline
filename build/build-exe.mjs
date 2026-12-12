// Builds dist/TrickLine.exe with the TrickLine icon and app details.
// Usage: node build/build-exe.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ResEdit from 'resedit';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'pkg.cmd' : 'pkg');
const target = 'node22-win-x64';
const out = path.join(root, 'dist', 'TrickLine.exe');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

// --no-bytecode: ship the code as plain JavaScript. Bytecode would have to be compiled by
// running the Windows runtime, which isn't possible when building on Linux with a custom runtime.
const runPkg = (env = {}, extra = []) => execFileSync(pkgBin, ['.', '--targets', target, '--output', out,
  '--no-bytecode', '--public-packages', '*', '--public', ...extra],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
const branded = path.join(root, 'build', '.node-win-x64-branded.exe');

// 1. First build makes sure pkg has downloaded its Windows Node runtime.
runPkg();

// 2. Put the icon and app details into that runtime (pkg builds the app on top of it).
const cacheDir = process.env.PKG_CACHE_PATH || path.join(os.homedir(), '.pkg-cache');
const bases = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/^fetched-v22\.[\d.]+-win-x64$/.test(e.name)) bases.push(p);
  }
})(cacheDir);
if (!bases.length) throw new Error('Could not find the Windows Node runtime in ' + cacheDir);

{
  const base = bases.sort().at(-1);
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(base));
  const res = ResEdit.NtExecutableResource.from(exe);

  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(root, 'build', 'icon.ico')));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const groupId = groups.length ? groups[0].id : 1;
  const lang = groups.length ? groups[0].lang : 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, groupId, lang, ico.icons.map((i) => i.data));

  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
  const [a, b, c] = version.split('.').map(Number);
  vi.setFileVersion(a, b, c, 0, 1033);
  vi.setProductVersion(a, b, c, 0, 1033);
  vi.setStringValues({ lang: 1033, codepage: 1200 }, {
    FileDescription: 'TrickLine',
    ProductName: 'TrickLine',
    CompanyName: 'TrickLine',
    InternalName: 'TrickLine',
    OriginalFilename: 'TrickLine.exe',
    LegalCopyright: `© ${new Date().getFullYear()} TrickLine`,
    FileVersion: version,
    ProductVersion: version,
  });
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  fs.writeFileSync(branded, Buffer.from(exe.generate()));
}

// 3. Rebuild on top of the branded runtime (PKG_NODE_PATH tells pkg to use our copy as-is).
runPkg({ PKG_NODE_PATH: branded });

// 4. Check the result actually carries the icon.
const built = ResEdit.NtExecutable.from(fs.readFileSync(out), { ignoreCert: true });
const builtRes = ResEdit.NtExecutableResource.from(built);
const iconCount = ResEdit.Resource.IconGroupEntry.fromEntries(builtRes.entries).length;
const desc = ResEdit.Resource.VersionInfo.fromEntries(builtRes.entries)[0]?.getStringValues({ lang: 1033, codepage: 1200 })?.FileDescription;
if (!iconCount || desc !== 'TrickLine') throw new Error('Icon/app details did not make it into the exe');
// Make sure the app's own code is inside (a failed compile step would silently leave it out).
const blob = fs.readFileSync(out);
for (const marker of ['TrickLine could not start', 'recordInboundSms', 'TrickLine phone app']) {
  if (!blob.includes(marker)) throw new Error('Built exe is missing app code: ' + marker);
}

// 5. Final build, compressed so the download is smaller.
runPkg({ PKG_NODE_PATH: branded }, ['--compress', 'Brotli']);
fs.rmSync(branded, { force: true });
console.log(`Built ${path.relative(root, out)} v${version} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB) with TrickLine icon`);
