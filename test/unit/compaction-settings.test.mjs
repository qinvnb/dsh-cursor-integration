import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {compactionSettings,collectNestedCompactionRatios,patchNestedCompaction} from '../../src/compaction-settings.js';
import {isPendingCompactionConflict,patchNestedCompactionYaml} from '../../src/compaction-profile.js';

test('only an inactive same-named preset can use the scoped compaction save',()=>{
 const pending='compaction-basic (test-compaction): pending (waiting for service: tokenMeter)';
 const warning='dsh: warning: 1 entry did not activate';
 assert.equal(isPendingCompactionConflict(new Error(warning+'\n'+pending)),true);
 assert.equal(isPendingCompactionConflict(new Error(warning+'\n'+pending.replace('compaction-basic','some-other-entry'))),false);
 assert.equal(isPendingCompactionConflict(new Error(warning+'\n'+pending.replace('pending','failed'))),false);
 assert.equal(isPendingCompactionConflict(new Error(warning+'\n'+pending+'\nother: import failed')),false);
});

test('non-volatile native configuration uses ConfigEditor and preserves other fields',async()=>{
 const entry={options:{id:'compaction-basic'}};
 let config={thresholdRatio:0.7,retainRatio:0.16,modelPolicies:[{provider:'other',model:'m',thresholdRatio:0.9}]},writes=0;
 const editor={configuration:()=>[{entry,inherited:{},override:structuredClone(config)}],edit:async(e,change)=>{
  assert.equal(e,entry);const next=change(structuredClone(config));
  if(next.thresholdRatio<=next.retainRatio)throw Error('BasicCompactionConfig: retainRatio (0.16) must be less than the resolved thresholdRatio (0.1)');
  config=next;writes++;
 }};
 const control=compactionSettings(editor);
 assert.equal(control.get().thresholdRatio,0.7);
 assert.equal((await control.set(0.55)).thresholdRatio,0.55);
 assert.equal(config.retainRatio,0.16);assert.equal(config.modelPolicies[0].thresholdRatio,0.9);
 assert.match((await control.set(0.1)).error,/保留比例/);assert.equal(config.thresholdRatio,0.55);
 assert.ok((await control.set(1.1)).error);assert.equal(writes,1);
 assert.equal(compactionSettings(undefined).get().available,false);
});

test('UI reads real native value without a SettingsForms namespace and never displays a fake 0.8',async()=>{
 const hooks=[];let at=0,effectStarted=false;const writes=[];
 const api={getCompactionSettings:async()=>({ok:true,value:{available:true,thresholdRatio:0.7}}),setCompactionThreshold:async ratio=>{
  writes.push(ratio);return {ok:true,value:{available:true,thresholdRatio:ratio}};
 }};
 const React={createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity)}),useEffect:fn=>{if(!effectStarted){effectStarted=true;fn();}},useState:initial=>{
  const id=at++;if(!(id in hooks))hooks[id]=initial;return [hooks[id],value=>{hooks[id]=value;}];
 }};
 const code=fs.readFileSync(new URL('../../client/settings.js',import.meta.url),'utf8').replace(/^import .*;\r?\n/gm,'').replaceAll('export function ','function ');
 const context={React,Icon:()=>null,Menu:()=>null,IconChevronDownOutlineRegular:()=>null};
 vm.runInNewContext(code+'\nglobalThis.Control=CompactionControl;',context);
 const render=()=>{at=0;return context.Control({api});};
 const nodes=v=>v&&typeof v==='object'?[v,...v.children.flatMap(nodes)]:[];
 let tree=render();assert.equal(nodes(tree).find(n=>n.type==='input').props.value,'');
 assert.equal(nodes(tree).find(n=>n.type==='button').props.disabled,true);
 await Promise.resolve();tree=render();assert.equal(nodes(tree).find(n=>n.type==='input').props.value,0.7);
 assert.equal(nodes(tree).find(n=>n.type==='button').props.disabled,false);
 nodes(tree).find(n=>n.type==='input').props.onChange({target:{value:'0.55'}});
 tree=render();await nodes(tree).find(n=>n.type==='button').props.onClick();
 assert.deepEqual(writes,[0.55]);tree=render();assert.equal(nodes(tree).find(n=>n.type==='input').props.value,0.55);
 nodes(tree).find(n=>n.type==='input').props.onChange({target:{value:'1.1'}});
 tree=render();await nodes(tree).find(n=>n.type==='button').props.onClick();assert.equal(writes.length,1);
});

test('compactionSettings detects presetMismatch and syncs nested preset compaction-basic entries without losing sibling settings',async()=>{
 const topEntry={options:{id:'compaction-basic'}};
 const presetEntry={options:{id:'preset-standard'}};
 let topConfig={thresholdRatio:0.6,retainRatio:0.16};
 let presetConfig={
  id:'standard',
  plugins:[
   {id:'compaction',name:'cordis:group',group:true,isolate:{compaction:true},config:[
    {id:'compaction-basic',name:'@deepseek-ai/dsh-compaction-basic'},
    {id:'tool-result-pruner',name:'@deepseek-ai/dsh-compaction-tool-result-pruner',config:{thresholdChars:8192}},
   ]},
  ],
 };
 const editor={
  configuration:()=>[
   {entry:topEntry,inherited:{},override:structuredClone(topConfig)},
   {entry:presetEntry,inherited:{},override:structuredClone(presetConfig)},
  ],
  edit:async(entry,change)=>{
   if(entry===topEntry)topConfig=change(structuredClone(topConfig));
   else if(entry===presetEntry)presetConfig=change(structuredClone(presetConfig));
  },
 };
 const control=compactionSettings(editor);
 const before=control.get();
 assert.equal(before.thresholdRatio,0.6);
 assert.equal(before.presetMismatch,true);

 const after=await control.set(0.6);
 assert.equal(after.thresholdRatio,0.6);
 assert.equal(after.presetMismatch,undefined);
 assert.deepEqual(collectNestedCompactionRatios(presetConfig.plugins),[0.6]);
 assert.equal(presetConfig.plugins[0].config[1].config.thresholdChars,8192);
 assert.equal(patchNestedCompaction([{id:'other'}],0.5).changed,false);
});

test('patchNestedCompactionYaml updates nested YAML compaction-basic entries while preserving sibling structure',()=>{
 const mkMap=obj=>{
  const map=new Map(Object.entries(obj));
  map.__isMap=true;
  return {
   __isMap:true,
   get:(k)=>map.get(k),
   set:(k,v)=>map.set(k,v),
   has:(k)=>map.has(k),
  };
 };
 const mkSeq=items=>({__isSeq:true,items});
 const leaf=mkMap({id:'compaction-basic',name:'@deepseek-ai/dsh-compaction-basic'});
 const pruner=mkMap({id:'tool-result-pruner',config:mkMap({thresholdChars:8192})});
 const group=mkMap({id:'compaction',group:true,config:mkSeq([leaf,pruner])});
 const plugins=mkSeq([group]);
 const doc={createNode:obj=>mkMap(obj)};
 const changed=patchNestedCompactionYaml(doc,plugins,0.6,{isMap:x=>Boolean(x?.__isMap),isSeq:x=>Boolean(x?.__isSeq)});
 assert.equal(changed,true);
 assert.equal(leaf.get('config').get('thresholdRatio'),0.6);
 assert.equal(pruner.get('config').get('thresholdChars'),8192);
});
