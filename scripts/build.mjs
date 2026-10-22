import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
await mkdir('lib', { recursive: true })
await build({ entryPoints:['src/runtime.ts'], outfile:'lib/runtime.js', bundle:true, platform:'node', format:'esm', target:'node22', packages:'external', keepNames:true })
await build({
  entryPoints:['src/client.tsx'], outfile:'lib/client.js', bundle:true,
  platform:'browser', format:'cjs', target:'es2022',
  external:['react','react/jsx-runtime','@deepseek-ai/dsh-client-ui-primitives','@deepseek-ai/dsh-client-store'],
  keepNames:true,
  // DSH serves client entries as browser scripts; its loader supplies require.
  banner: { js: 'window.__ModuleLoader__.load({ id: "dsh-delegation-control", factory: (require) => { var module = { exports: {} }; var exports = module.exports;' },
  footer: { js: 'return module.exports; } });' },
})
console.log('Built standalone host and client plugin entries.')
