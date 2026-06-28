// 一次性脚本:把 highlight.js core + 选定语种合并为浏览器可直接 <script> 加载的
// hljs.min.js(挂到 window.hljs)。不要每次启动服务都跑;升级依赖后手动执行一次。
//
// 用法:  node scripts/build-hljs-vendor.mjs
// 输出:  web/vendor/hljs.min.js

import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const HLJS_BASE = resolve(ROOT, 'node_modules/highlight.js/lib');
const PKG = JSON.parse(readFileSync(resolve(ROOT, 'node_modules/highlight.js/package.json'), 'utf8'));

const LANG_NAMES = [
  'javascript',
  'typescript',
  'python',
  'bash',
  'shell',
  'json',
  'go',
  'rust',
  'java',
  'cpp',
  'c',
  'sql',
  'yaml',
  'markdown',
  'xml',
  'css',
  'plaintext',
];

function read(name) {
  return readFileSync(resolve(HLJS_BASE, name), 'utf8');
}

// 移除源码末尾的 `module.exports = ...` 行,改用 IIFE + return 暴露 hljs 实例
function stripModuleExports(src) {
  return src.replace(/\nmodule\.exports\s*=[\s\S]*$/m, '');
}

// hljs core.js 中只 export 一个函数 `function highlight(hljs){...}`,内部 HLJS() 工厂
// 会被调用一次得到全局实例。我们把这个函数体保留并 return 它。
const coreSrc = stripModuleExports(read('core.js'));

// 每种语言的源也是 `function langName(hljs){...} ... module.exports = langName`,
// 包成 IIFE 让内部的 const 不互相污染,然后把 IIFE 返回的注册函数挂在 hljs 上。
const langBlocks = LANG_NAMES.map((name) => {
  const src = stripModuleExports(read(`languages/${name}.js`));
  return `  hljs.registerLanguage(${JSON.stringify(name)}, (function () {\n${src}\nreturn ${name};\n  })());`;
});

const out = `/* highlight.js v${PKG.version} — core + ${LANG_NAMES.length} languages */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.hljs = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
${coreSrc}
  // 把 core 暴露的实例另存一份引用,方便后面注册语言
  var hljs = highlight;
${langBlocks.join('\n')}
  return hljs;
}));
`;

const outPath = resolve(ROOT, 'web/vendor/hljs.min.js');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, out, 'utf8');
console.log(`Wrote ${outPath} (${out.length} bytes, ${LANG_NAMES.length} languages)`);
