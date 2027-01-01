// Run from the separate, unmodified Pi Kit checkout, with dependencies installed there.
import {build} from 'esbuild';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const out=fileURLToPath(new URL('.',import.meta.url));
const common={bundle:true,tsconfig:'tsconfig.base.json',logLevel:'warning'};
for(const [name,file] of [['runner','apps/backend/src/agui/pi-agent-runner.ts'],['agent','libs/chat/data/src/lib/thread-replay-agent.ts']])
 await build({...common,entryPoints:[file],packages:'external',platform:'node',format:'cjs',outfile:resolve(out,name+'.cjs')});
await build({...common,platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"development"'},stdin:{
 resolveDir:process.cwd(),contents:[
 "import '@angular/compiler';",
 "import {MarkdownService} from './libs/shared/markdown/src/lib/markdown.ts';",
 "import {markdownFragment} from './libs/shared/markdown/src/lib/markdown-dom.ts';",
 "const markdown=new MarkdownService();",
 "window.projectAnswer=text=>document.querySelector('main').replaceChildren(markdownFragment(markdown.document(text).html));"
 ].join('\n')
},outfile:resolve(out,'markdown.js')});
