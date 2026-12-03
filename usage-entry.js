import React from 'react';
import {Icon} from './client/icons.js';
import {Popup} from './client/popup.js';
import {Menu, IconChevronDownOutlineRegular} from '@deepseek-ai/dsh-client-ui-primitives';
import {remoteInfo} from './src/usage/remote.js';
import {createUsageStore} from './src/usage/ui-store.js';
import {styles} from './src/usage/styles.js';
import {openUsagePage} from './src/usage/switch.js';
import {canRetryTurn,submitSessionRetry} from './src/usage/retry.js';
import {ContextPill} from './client/context.js';
import {selectDockQuotas,summarizeCheckpoint,summarizeCompaction} from './src/usage/dock-model.js';
const h = React.createElement;
const money = n => n === null || n === undefined ? '未提供' : '$' + n.toFixed(2);
const number = n => typeof n === 'number' ? n.toLocaleString('zh-CN') : '—';
const percent = n => typeof n === 'number' ? n.toFixed(1).replace(/\.0$/, '') + '%' : '—';
const date = value => value ? new Date(value).toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '—';
const quotaNames = {auto:'Cursor 模型',api:'其它模型',onDemand:'个人按需'};
const tone = (key, value) => typeof value === 'number' && value >= 95 ? 'danger' : typeof value === 'number' && value >= 80 ? 'warn' : key;
const heading=(name,label)=>h('h3',null,h(Icon,{name}),label);
function Ring({item, size=16}) {
  const used=item?.percent, value=typeof used==='number'?Math.max(0,Math.min(100,used)):0;
  const strokeWidth=size>24?2:2.8;
  const circumference=43.9823;
  const length=value/100*circumference;
  return h('svg',{width:size,height:size,viewBox:'0 0 20 20',className:'cu-ring','aria-hidden':true},
    h('circle',{cx:10,cy:10,r:7,fill:'none',stroke:'currentColor',opacity:.16,strokeWidth}),
    value>0?h('circle',{cx:10,cy:10,r:7,fill:'none',stroke:'currentColor',className:'cu-tone-'+tone(item?.key,used),strokeWidth,strokeDasharray:`${length} ${circumference-length}`,transform:'rotate(-90 10 10)'}):null);
}

export const inject = ['slots', 'remote', 'sessions'];
export async function apply(ctx) {
  await ctx.remote.$mount(remoteInfo);
  let store, api;
  const useUsage = () => React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  function Dock({useProjection,useSession,useInput,sessionId} = {}) {
    const running=useSession?.(s=>s.running)??false;
    const subagent=useSession?.(s=>s.subagent)??null;
    const removed=useSession?.(s=>s.removed)??false;
    const openState=useSession?.(s=>s.openState)??'open';
    const pendingSubmissions=useSession?.(s=>s.pendingSubmissions?.length??0)??0;
    const retryableFailure=useProjection?.('conversationContinuation')??null;
    const inbox=useProjection?.('inbox');
    const hasQueued=(inbox?.['next-turn']?.length??0)>0||Boolean(inbox?.['next-step']?.some(m=>m?.source?.kind==='user'));
    const inputModel=useInput?.(s=>typeof s.model==='string'?s.model:s.model?.id??s.model?.model);
    const [display,setDisplay]=React.useState(null);
    const displayRevision=React.useRef(0);
    const modelRoute=useProjection?.('cursorContextRoute');
    const breakdown=useProjection?.('contextBreakdown');
    const compaction=useProjection?.('cursorCompactionStatus');
    const {data, busy, switching, error} = useUsage();
    const [navigationError,setNavigationError] = React.useState('');
    const [retrying,setRetrying]=React.useState(false);
    const [retryError,setRetryError]=React.useState('');
    React.useEffect(()=>{setRetrying(false);setRetryError('');},[sessionId,retryableFailure,running]);
    const model=(running?modelRoute?.model:inputModel||modelRoute?.model)?.split('@')[0];
    React.useEffect(()=>{
      let alive=true,timer;
      async function read(){
        const revision=displayRevision.current;
        try{const r=await api.getDisplayState(sessionId??'');if(alive&&r.ok&&revision===displayRevision.current)setDisplay(r.value);}
        finally{if(alive)timer=setTimeout(()=>{read().catch(()=>{});},running?3000:30000);}
      }
      read().catch(()=>{});return ()=>{alive=false;clearTimeout(timer);};
    },[sessionId,model,running,switching]);
    const ref=running ? (Number.isFinite(modelRoute?.started) && display?.session?.time>=modelRoute.started && display.session.model===model?display.session.ref:modelRoute?.accountRef) : display?.defaults?.[model]??display?.fallback;
    const displayed=display?.keys.find(row=>row.id===ref);
    const accountChoices=display?.keys??[];
    const manual=Boolean(display?.manual);
    const account=displayed?.account,info=account?.data;
    const stale = Boolean(error || account?.error);
    const identity = displayed?.label || (running?'等待本轮账号记录':'读取默认账号…');
    const title = ['当前密钥：' + identity, stale ? '数据可能未更新：' + (error || account?.error) : '',
      ...(info?.meters ?? []).map(m => `${m.label}：已用 ${m.unit === 'percent' ? percent(m.percent) : money(m.used)}，剩余 ${m.unit === 'percent' ? percent(m.remaining) : money(m.remaining)}`),
      info ? `账期结束：${date(info.periodEnd)}` : '',
      data?.local?.today ? `DSH 今天：${number(data.local.today.calls)} 个调用步骤，已校准 ${number(data.local.today.totalTokens)} Token（${data.local.today.reportedCalls} 条用量记录）` : '',
      account?.fetchedAt ? `更新：${date(account.fetchedAt)}` : '', '点击查看用量明细'].filter(Boolean).join('\n');
    const cursor=modelRoute?.provider==='cursor';
    const canRetry=canRetryTurn({cursor,retryableFailure,running,removed,openState,pendingSubmissions,subagent,hasQueued});
    const onRetry=async()=>{
      if(!canRetry||retrying)return;
      setRetrying(true);setRetryError('');
      try{const result=await submitSessionRetry(ctx,sessionId);if(!result.ok)setRetryError(result.message);}
      finally{setRetrying(false);}
    };
    const checkpoint=display?.sessionId===sessionId?display.path:null;
    const checkpointSummary=summarizeCheckpoint(checkpoint);
    const compactionSummary=summarizeCompaction(compaction,date);
    const compressionFailed=compaction?.status==='failed';
    const compressionCancelled=compaction?.error==='已取消压缩';
    const recoveryLabels = {
      native_reuse: '原生会话复用',
      native_checkpoint_resume: '原生检查点恢复',
      native_tool_continuation: '原生工具续接',
      semantic_rebuild: '基于历史语义重建',
      fresh: '新建会话',
    };
    const recoveryText = recoveryLabels[modelRoute?.recoveryMode] ?? null;
    const showCompaction=Boolean(cursor||compaction?.status==='running'||compressionFailed||compaction?.summarized||compaction?.pruned||(compaction?.sdkSummaries??0)>0);
    const quotaView=selectDockQuotas(info?.meters,model);
    const routeLabel=(data?.routes?.[modelRoute?.model?.split('@')[0]]??data?.defaultRoute)==='direct'?'优先直连':'优先代理';
    const retryAction=canRetry?h('span',{className:'cu-retry-wrap'},
      h('button',{type:'button',className:'cu-retry-btn',disabled:retrying,'aria-busy':retrying,onClick:onRetry},
        h(Icon,{name:'refresh'}),retrying?'正在重试…':'重试'),
      retryError?h('span',{className:'cu-retry-error',role:'alert'},retryError):null):null;
    const quotaTrigger=[
      h(Ring,{key:'ring',item:quotaView.active,size:16}),
      h('span',{key:'percent',className:'dcp-context-label'},percent(quotaView.active?.percent)),
      h('span',{key:'name',className:'cu-context-cap cu-pill-text'},quotaNames[quotaView.activeKey]),
    ];
    return h('span', {className: 'cu-dock cu-bar', 'aria-label':'Cursor 状态栏'}, h('style', null, styles),
      h(Popup,{label:'查看和切换 Cursor 账号',trigger:[h(Icon,{key:'icon',name:'account'}),h('span',{key:'name',className:'cu-key-label'},switching?'切换中…':identity)]},close=>h(React.Fragment,null,
        h('strong',{className:'ci-popup-heading'},h(Icon,{name:'account'}),'当前账号'),
        h('div',{className:'ci-popup-row'},h('span',null,'本轮使用'),h('span',null,identity)),
        h('div',{className:'ci-popup-row'},h('span',null,'选择方式'),h('span',null,manual?'手动指定':'自动选择')),
        modelRoute?.provider==='cursor' && data ? h('div',{className:'ci-popup-row'},h('span',null,'优先线路'),h('span',null,routeLabel)) : null,
        h('div',{className:'ci-popup-options','aria-label':'选择下一轮使用的账号'},
          ...[{id:'@auto',label:'自动选账号'},...accountChoices].map(row=>{
            const selected=row.id==='@auto'?!manual:manual&&row.id===display?.fallback;
            return h('button',{key:row.id,type:'button',className:'ci-popup-option',disabled:switching||!accountChoices.length,
              'aria-pressed':selected,onClick:async()=>{
                const selection=await store.selectKey(row.id);
                if(selection){displayRevision.current++;setDisplay(current=>({...current,...selection}));close();}
              }},
              h(Icon,{name:row.id==='@auto'?'refresh':'account'}),h('span',null,row.label),selected?h(Icon,{name:'check'}):null);
          })),
        error?h('div',{className:'ci-popup-note',role:'alert'},error):null,
        h('div',{className:'ci-popup-note'},'切换对新请求生效，正在运行的请求继续使用原账号。'))),
      h(ContextPill,{route:modelRoute,breakdown}),
      h(Popup,{label:'查看 Cursor 全部额度明细',trigger:quotaTrigger},
        h('strong',{className:'ci-popup-heading'},h(Icon,{name:'chart'}),'账号额度 · ',identity),
        h('div',{className:'ci-popup-row'},h('span',null,'当前模型类别'),h('span',null,quotaNames[quotaView.primaryKey]+(quotaView.primaryExhausted?'（已满，切换个人按需）':''))),
        ...[['auto','Cursor 模型'],['api','其它模型'],['onDemand','个人按需']].map(([key,label])=>{
          const item=info?.meters.find(m=>m.key===key), used=item?.percent;
          const pct=typeof used==='number'?Math.max(0,Math.min(100,used)):0;
          const value=n=>item?.unit==='usd'?money(n):percent(n);
          return h('div',{key,className:'cu-quota-group'},
            h('div',{className:'ci-popup-row'},h('span',{className:'cu-quota-title'},h(Ring,{item,size:14}),label),h('span',{className:'dcp-context-label'},percent(used))),
            h('div',{className:'cu-track',role:'progressbar','aria-label':`${label} 进度`,'aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':typeof used==='number'?Math.round(pct):undefined},
              h('div',{className:'cu-track-fill cu-tone-'+tone(key,used),style:{width:pct+'%'}})),
            h('div',{className:'ci-popup-row'},h('span',null,'已用 / 剩余'),h('span',null,value(item?.used)+' / '+value(item?.remaining))),
            item?.unit==='usd'?h('div',{className:'ci-popup-row'},h('span',null,'额度上限'),h('span',null,money(item.limit))):null);
        }),
        h('div',{className:'ci-popup-row'},h('span',null,'当前账期'),h('span',null,info?date(info.periodStart)+' — '+date(info.periodEnd):'—')),
        h('div',{className:'ci-popup-row'},h('span',null,'最近更新'),h('span',null,date(account?.fetchedAt))),
        h('div',{className:'ci-popup-note'},stale?'查询暂不可用，当前为上次保存的数据。':info?'显示后台缓存数据，点击不会重新查询。':'暂无额度数据，等待后台刷新。'),
        h('button',{type:'button',className:'ci-popup-action',onClick:()=>{setNavigationError(openUsagePage(ctx.slots)?'':'无法打开用量页，请从设置进入。');}},h(Icon,{name:'chart'}),'打开完整用量页')),
      cursor && h(Popup,{label:'查看检查点详情：'+checkpointSummary.detail,trigger:[
        h(Icon,{key:'icon',name:checkpointSummary.icon,className:'cu-pill-icon-'+checkpointSummary.tone}),
        h('span',{key:'text',className:'cu-pill-text cu-pill-'+checkpointSummary.tone},checkpointSummary.short),
      ]},
        h('strong',{className:'ci-popup-heading'},h(Icon,{name:checkpointSummary.icon}),'检查点详情'),
        h('div',{className:'ci-popup-row'},h('span',null,'当前状态'),h('span',null,checkpointSummary.detail)),
        recoveryText ? h('div',{className:'ci-popup-row'},h('span',null,'恢复方式'),h('span',null,recoveryText)) : null,
        h('div',{className:'ci-popup-row'},h('span',null,'当前模型'),h('span',null,(model||'—')+(modelRoute?.maxMode?' · Max':''))),
        h('div',{className:'ci-popup-row'},h('span',null,'当前账号'),h('span',null,identity)),
        data ? h('div',{className:'ci-popup-row'},h('span',null,'优先线路'),h('span',null,routeLabel)) : null,
        h('div',{className:'ci-popup-note'},'检查点用于复用或恢复 Cursor SDK 会话，区分原生复用/检查点恢复与基于历史的语义重建。')),
      showCompaction && h(Popup,{label:'查看上下文压缩详情：'+compactionSummary.detail,trigger:[
        h(Icon,{key:'icon',name:compactionSummary.icon,className:'cu-pill-icon-'+compactionSummary.tone}),
        h('span',{key:'text',className:'cu-pill-text cu-pill-'+compactionSummary.tone},compactionSummary.short),
      ]},
        h('strong',{className:'ci-popup-heading'},h(Icon,{name:compactionSummary.icon}),'上下文压缩详情'),
        h('div',{className:'ci-popup-row'},h('span',null,'摘要状态'),h('span',null,compactionSummary.detail)),
        h('div',{className:'ci-popup-row'},h('span',null,'最近摘要'),h('span',null,compaction?.summarized?date(compaction.summarized):'—')),
        h('div',{className:'ci-popup-row'},h('span',null,'工具裁剪'),h('span',null,compaction?.pruned?date(compaction.pruned)+(Number.isFinite(compaction.prunedTokens)?' · 节省 '+number(compaction.prunedTokens)+' Token':''):'尚无裁剪记录')),
        (compaction?.sdkSummaries??0)>0 ? h('div',{className:'ci-popup-row'},h('span',null,'SDK 原生摘要'),h('span',null,number(compaction.sdkSummaries)+' 次'+((compaction.sdkSummaryFallbacks??0)>0?'（含 '+number(compaction.sdkSummaryFallbacks)+' 次回退裁剪）':''))) : null,
        compressionFailed && !compressionCancelled ? h('div',{className:'ci-popup-row'},h('span',null,'失败原因'),h('span',null,compaction.error||'请稍后重试')) : null,
        compaction?.started ? h('div',{className:'ci-popup-row'},h('span',null,'最近触发'),h('span',null,date(compaction.started))) : null,
        h('div',{className:'ci-popup-note'},'达到阈值后自动裁剪工具输出或生成上下文摘要，以延续长对话。')),
      retryAction,
      stale?h('span',{className:'cu-stale',title},'未更新'):null,
      navigationError?h('span',{className:'cu-stale',role:'status'},navigationError):null);
  }
  function Panel() {
    const {data, busy, error} = useUsage();
    const [range, setRange] = React.useState('cycle');
    const [menuOpen, setMenuOpen] = React.useState(false);
    const selectorRef = React.useRef(null);
    const [all, setAll] = React.useState(null);
    const [allBusy, setAllBusy] = React.useState(false);
    const [allError, setAllError] = React.useState('');
    const [checks,setChecks]=React.useState(null);
    const [checkError,setCheckError]=React.useState('');
    React.useEffect(()=>{
      let alive=true,timer;
      const poll=async()=>{try{const response=await api.getRouteChecks();if(alive&&response.ok){setChecks(response.value);if(response.value.running)timer=setTimeout(poll,1500);else store.refresh();}}catch{if(alive)setCheckError('无法读取检测进度');}};
      void poll();return ()=>{alive=false;clearTimeout(timer);};
    },[checks?.running]);
    async function toggleChecks(){try{setCheckError('');const reply=checks?.running?await api.stopRouteChecks():await api.startRouteChecks();if(reply.ok)setChecks(reply.value);else setCheckError('线路检测操作失败');}catch{setCheckError('线路检测服务暂不可用');}}
    const refreshAll = async()=>{
      if (allBusy) return;
      setAllBusy(true);setAllError('');
      try {
        const result = await api.getAllSnapshots();
        if (result.ok) {setAll(result.value);void Promise.resolve(store.refresh()).finally(()=>setAll(null));}
        else setAllError('全部密钥查询失败，请重试。');
      } catch {setAllError('DSH 连接暂时不可用，请重试。');}
      finally {setAllBusy(false);}
    };
    const refresh = store.refresh;
    const account = data?.account, local = data?.local, usage = local?.[range];
    const allAccounts = all?.accounts ?? data?.keys ?? [];
    const stat = (label, value, hint) => h('div', {className: 'cu-stat'}, h('span', null, label), h('strong', null, value), hint ? h('small', null, hint) : null);
    const meter = item => h('div',{key:item.key,className:'cu-quota',title:item.key==='api'?'Claude、GPT、Gemini 等其它模型的额度池':item.key==='auto'?'Auto、Composer 等 Cursor 模型的额度池':'个人按需已用金额占上限的比例'},
      h('span',{className:'cu-quota-name'},quotaNames[item.key]??item.label),
      h('div',{className:'cu-quota-ring',role:'img','aria-label':`${quotaNames[item.key]??item.label} 已用 ${percent(item.percent)}`},h(Ring,{item,size:64}),
        h('span',{className:'cu-quota-percent'},percent(item.percent))),
      h('span',{className:'cu-sub'},'已用比例'),
      h('span',{className:'cu-quota-remaining'},'剩余 '+(item.unit==='percent'?percent(item.remaining):money(item.remaining))),
      item.unit==='usd'?h('span',{className:'cu-sub'},money(item.used)+' / '+money(item.limit)):null);
    return h('section', {className: 'cu-root'}, h('style', null, styles),
      h('header', {className: 'cu-line'}, h('div', null, h('h2', null, 'Cursor 用量'), h('p', {className: 'cu-sub'}, '账号额度 · 模型线路 · DSH 调用统计')),
        h('button', {type: 'button', onClick: refresh, disabled: busy},h(Icon,{name:'refresh'}),busy ? '查询中…' : '刷新')),
      error ? h('p', {role: 'alert', className: 'cu-notice'},h(Icon,{name:'warning'}),error) : null,
      h('article',{className:'cu-card'},heading('chart','账号池总体用量'),
        h('div',{className:'cu-quotas'},...(data?.totals??[]).map(item=>h('div',{key:item.key,className:'cu-quota'},
          h('span',{className:'cu-quota-name'},quotaNames[item.key]),
          h('div',{className:'cu-quota-ring'},h(Ring,{item,size:64}),h('span',{className:'cu-quota-percent'},percent(item.percent))),
          item.money?h(React.Fragment,null,
            h('span',{className:'cu-quota-remaining'},'已用 '+money(item.money.used)),
            h('span',{className:'cu-sub'},'上限 '+money(item.money.limit)+' · 剩余 '+money(item.money.remaining)),
            item.money.count<item.money.total?h('span',{className:'cu-sub'},'金额覆盖 '+item.money.count+'/'+item.money.total+' 个账号'):null):
            h('span',{className:'cu-sub'},'金额未提供'),
          h('small',{className:'cu-sub'},(item.weighted?'按额度加权':'账号平均')+' · '+item.count+'/'+item.total+' 个账号')))),
        data?.pool && h('p',{className:'cu-sub'},(data.pool.manual?'手动指定':'自动选账号')+' · 本期已过 '+data.pool.cycle.elapsed+' / '+data.pool.cycle.days+' 天 · 个人按需软上限 '+percent(data.pool.cycle.percent)),
        data?.pool?.warning && h('p',{className:'cu-notice',role:'status'},data.pool.warning)),
      h('article',{className:'cu-card'},h('div',{className:'cu-line'},heading('network','模型线路'),h('button',{type:'button',className:'cu-button',onClick:toggleChecks},h(Icon,{name:'network'}),checks?.running?'停止检测':'一键检测模型线路')),
        h('p',{className:'cu-sub'},'每个已配置模型分别直连和走代理发送一次短请求，会消耗账号额度。直连成功后，新一轮优先直连。'),
        (checkError||checks?.error)&&h('p',{role:'status'},checkError||checks.error),
        checks?.rows?.length>0 && h('details',{open:true},h('summary',null,'已完成 '+checks.rows.filter(row=>![row.direct,row.proxy].some(value=>['待检测','检测中','已停止'].includes(value))).length+' / '+checks.rows.length),
        h('div',{style:{maxHeight:280,overflow:'auto'}},h('table',null,h('thead',null,h('tr',null,...['模型','直连','代理','优先线路'].map(name=>h('th',{key:name},name)))),h('tbody',null,...checks.rows.map(row=>h('tr',{key:row.id,title:row.label},h('td',null,row.id),h('td',null,row.direct),h('td',null,row.proxy),h('td',null,row.preferred==='direct'?'直连':'代理')))))))),
      h('article',{className:'cu-card'},
        h('div',{className:'cu-line'},h('div',null,heading('key','当前使用的密钥'),
          h('p',{className:'cu-sub'},data?.active ? data.active.label + ' · ' + data.active.keyHint : '读取中…')),
          h('span',{className:'cu-active-badge'},'使用中')),
        h('p',{className:'cu-sub'},'切换或添加密钥：设置 → Cursor 集成。仅显示末四位，完整密钥保留在凭据配置中。')),
      h('article',{className:'cu-card'},
        h('div',{className:'cu-line'},heading('account','全部密钥用量'),
          h('button',{type:'button',onClick:refreshAll,disabled:allBusy,'aria-busy':allBusy},h(Icon,{name:'refresh'}),allBusy ? '正在查询全部…' : '一键查询全部密钥')),
        h('p',{className:'cu-sub'},'默认展示最近缓存的各密钥当前账期额度；点击右侧按钮立即刷新，不会切换当前密钥。同一 Cursor 账号的多个密钥可能显示相同额度，不叠加。'),
        allError ? h('p',{className:'cu-notice',role:'alert'},allError) : null,
        !allAccounts.length ? h('p',{className:'cu-sub'},busy ? '正在读取密钥用量…' : '暂无已缓存的密钥用量，点击上方按钮立即查询。') :
          allAccounts.map(row=>h('section',{key:row.id,className:'cu-account-row'},
            h('div',{className:'cu-line'},h('h3',null,row.label,' ',h('span',{className:'cu-sub'},row.keyHint)),
              row.id===data?.active?.id ? h('span',{className:'cu-active-badge'},'使用中') : null),
            row.account?.error ? h('p',{className:'cu-notice',role:'status'},row.account.error,row.account?.data ? ' 以下为上次成功的数据。' : '') : null,
            h('div',{className:'cu-quotas'},...['auto','api','onDemand'].map(key=>meter(row.account?.data?.meters.find(item=>item.key===key) ?? {key,label:quotaNames[key],percent:null,remaining:null,unit:'percent'}))),
            row.account?.data ? h('p',{className:'cu-sub'},'账期 ',date(row.account.data.periodStart),' — ',date(row.account.data.periodEnd)) : null,
            h('p',{className:'cu-sub'},'数据更新 ',date(row.account?.fetchedAt))))),
      h('article', {className: 'cu-card'}, h('div', {className: 'cu-line'}, heading('account','账号套餐'), h('span', {className: 'cu-tag'}, ({enterprise:'团队套餐',pro:'Pro',pro_plus:'Pro+',ultra:'Ultra',free:'免费套餐'})[account?.data?.membership]??account?.data?.membership??'读取中')),
        account?.error ? h('p', {className: 'cu-notice', role: 'status'}, account.error, account.data ? ' 以下为上次成功的数据。' : '') : null,
        account?.data ? h(React.Fragment, null,
          h('p', {className: 'cu-sub'}, '账期 ', date(account.data.periodStart), ' — ', date(account.data.periodEnd)),
          h('div',{className:'cu-quotas'},...account.data.meters.map(meter)),
          h('p', {className: 'cu-sub'}, '数据更新 ', date(account.fetchedAt), ' · 账号用量包含其他 Cursor 客户端'))
          : h('p', {className: 'cu-sub'}, busy ? '正在读取官方用量…' : '暂无账号用量')),
      h('article', {className: 'cu-card'}, h('div', {className: 'cu-line'}, heading('chart','DSH 调用统计'),
        h(Menu,{open:menuOpen,onClose:()=>setMenuOpen(false),items:[{id:'today',label:'今天'},{id:'cycle',label:local?.cycleSource==='calendar'?'本月':'当前账期'},{id:'all',label:'全部历史'}],selectedId:range,
          onSelect:id=>{selectorRef.current?.focus({preventScroll:true});setMenuOpen(false);setRange(id);},align:'end',portal:true,
          anchor:h('button',{ref:selectorRef,type:'button',className:'cu-range','aria-label':'统计范围','aria-haspopup':'menu','aria-expanded':menuOpen,onClick:()=>setMenuOpen(!menuOpen)},
            range==='today'?'今天':range==='all'?'全部历史':local?.cycleSource==='calendar'?'本月':'当前账期',h(IconChevronDownOutlineRegular,{'aria-hidden':true}))})),
        local?.scanning ? h('p', {className: 'cu-sub'}, usage ? '正在后台更新本地会话统计，以下为上次缓存结果…' : '正在后台扫描本地会话统计…') : null,
        local?.error ? h('p', {className: 'cu-notice'}, local.error) : null,
        h('div', {className: 'cu-grid'}, stat('DSH 调用步骤', number(usage?.calls), usage ? `失败 / 中断 ${number(usage.failed)}` : null),
          stat('Token 合计', number(usage?.totalTokens), usage ? `${usage.reportedCalls} 次有用量记录` : null),
          stat('输入 / 输出', usage ? number(usage.inputTokens) + ' / ' + number(usage.outputTokens) : '—'),
          stat('缓存读 / 写', usage ? number(usage.cacheReadTokens) + ' / ' + number(usage.cacheWriteTokens) : '—')),
        h('div',{className:'cu-grid'},
          stat('SDK 发送',number(usage?.sdkSends)),stat('SDK 新建 / 重建',number(usage?.sdkCreates)),
          stat('检查点恢复',number(usage?.sdkResumes)),stat('DSH 自动重试',number(usage?.hostRetries)),
          stat('SDK 内部重试','未统计')),
        usage?.uncalibratedRecords?h('p',{className:'cu-sub'},number(usage.uncalibratedRecords)+' 条历史用量口径无法确认，已单列且不计入 Token 合计。原会话记录保留。'):null,
        range === 'cycle' && local?.models?.length ? h('div', {className: 'cu-models'}, ...local.models.map(item => h('div', {key: item.model, className: 'cu-line'},
          h('span', null, item.model), h('span', {className: 'cu-sub'}, `${number(item.calls)} 步 · ${number(item.totalTokens)} Token`)))) : null,
        h('p', {className: 'cu-sub', title:'历史仅保存 Token，不按模型标价推算实收费用。'}, 'DSH 单独费用未提供 · 本地历史统计包含所有密钥'),
        h('p',{className:'cu-sub'},'SDK 次数按已记录诊断统计，旧记录可能不完整；DSH 步骤与官方计费事件不是同一口径。'),
        local?.skippedSessions ? h('p', {className:'cu-sub'}, `${local.skippedSessions} 个会话未能读取，统计可能不完整。`) : null),
      h('footer', {className: 'cu-sub cu-line'}, h('span',null,'用量后台刷新间隔 '+(data?.pool?.refreshMinutes??5)+' 分钟'), h('a', {href: 'https://cursor.com/dashboard?tab=usage', target: '_blank', rel: 'noopener noreferrer'}, '官网用量 ↗')));
  }
  ctx.inject(['remote.cursorIntegrationUsage'], child => {
    api = child.remote.cursorIntegrationUsage;
    store = createUsageStore(api);
    child.effect(() => () => store.dispose());
    child.slots.inject('settings.section', () => child.slots.register({name: 'settings.section', id: 'cursor-integration-usage', order: 25, label: () => 'Cursor 用量'}, Panel));
    child.slots.inject('settings.section.icon', () => child.slots.register({name: 'settings.section.icon', id: 'cursor-integration-usage'}, ({size}) => h(Icon,{name:'chart',size})));
    child.slots.inject('conversation.composer.dock', () => child.slots.register({name:'conversation.composer.dock', id:'cursor-integration-usage', order:10}, Dock));
  });
}
