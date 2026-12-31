// BTC consolidation boxes. All times are UTC epoch seconds.
// A sample is available at the END of a daily candle, never at its open.
const VTC = (() => {
  'use strict'
  const DAY = 86400
  const date = t => new Date(t * 1000).toISOString().slice(0,10)
  const since = Date.UTC(2020,0,1)/1000
  // Only completed episodes may enter history. At each close, match
  // episodes that were still active at the same age after confirmation.
  function forecast(history,elapsed,time) {
    if(history.length<5)return null
    const sorted=history.slice().sort((a,b)=>a-b)
    // Sparse tail: reuse residual lifetimes at the last age with >=5 peers.
    const matchedAge=Math.min(elapsed,sorted.at(-5)-1)
    const peers=sorted.filter(n=>n>matchedAge)
    const days=q=>{
      const pos=(peers.length-1)*q, i=Math.floor(pos)
      return Math.round(peers[i]+(pos-i)*((peers[i+1]??peers[i])-peers[i]))-matchedAge
    }
    const left=days(.5)
    return {target:time+left*DAY,left,early:time+days(.25)*DAY,late:time+days(.75)*DAY,
      count:peers.length,matchedAge,tail:matchedAge<elapsed}
  }

  // Times are UTC candle opens. These parameters were calibrated on the
  // marked intervals. Box dates never participate in the detector.
  const defaults = Object.freeze({
    fast:10, fastPct:10.5, slow:12, slowPct:11.5,
    quiet:19, dailyPct:12, netPct:4, ratio:100, ref:19,
    lookback:40, buffer:0.5, confirm:2, reset:0
  })
  const classic = Object.freeze({...defaults,fast:3,fastPct:8,slow:7,slowPct:10,
    quiet:3,dailyPct:3,netPct:0,ref:3,lookback:0,buffer:0,confirm:1,reset:1})
  const groups = [
    ['急变 · 任一周期达到阈值', [
      ['fast','短周期','天',1,90],['fastPct','涨跌幅 ≥','%',0.1,100],
      ['slow','长周期','天',1,180],['slowPct','涨跌幅 ≥','%',0.1,100]]],
    ['退出震荡 · 过滤区间内的急涨急跌', [
      ['lookback','前高低回看','天',0,180],['buffer','突破幅度','%',0,30],
      ['confirm','同向突破','天',1,5]]],
    ['震荡确认 · 以下条件同时满足', [
      ['quiet','连续观察','天',3,120],['dailyPct','单日涨跌 <','%',0.1,100],
      ['netPct','区间净变动 ≤','%',0,100],['ref','前期对照','天',1,180],
      ['ratio','均方根比 <','%',0,300]]]
  ]
  const fields=groups.flatMap(g=>g[1])
  function valid(o) {
    return !!o && fields.every(([key,,unit,min,max])=>Number.isFinite(o[key]) &&
      o[key]>=min && o[key]<=max && (unit!=='天'||Number.isInteger(o[key]))) &&
      [0,1].includes(o.reset)
  }
  function analyse(rows,rule=defaults) {
    const c=valid(rule)?rule:defaults
    const points=[],cycles=[],history=[]
    let mode='wait',base=0,start,quiet=0,mean,m2,active
    const price=i=>rows[i][1]
    const change=(i,n)=>100*Math.abs(price(i)/price(i-n)-1)
    function rms(i,n) {
      let sum=0
      for(let j=0;j<n;j++)sum+=change(i-j,1)**2
      return Math.sqrt(sum/n)
    }
    // The final breakout must clear the buffer. Earlier closes in the
    // sequence need only make a fresh closing extreme in the same direction.
    function outside(i) {
      if(!c.lookback)return true
      let side=0
      for(let j=0;j<c.confirm;j++){
        let lo=Infinity,hi=-Infinity
        for(let k=i-j-c.lookback;k<i-j;k++){
          lo=Math.min(lo,price(k));hi=Math.max(hi,price(k))
        }
        const pad=j===0?c.buffer/100:0, v=price(i-j)
        const dir=v>=hi*(1+pad)?1:v<=lo*(1-pad)?-1:0
        if(!dir || (side && side!==dir))return false
        side=dir
      }
      return true
    }
    const warm=Math.max(c.fast,c.slow,c.ratio?c.quiet+c.ref:c.quiet,c.lookback?c.lookback+c.confirm-1:0)
    function include(i) {
      const v=price(i),n=(rows[i][0]-start)/DAY
      active.high=Math.max(active.high,v)
      active.low=Math.min(active.low,v)
      if(!n)return
      const r=Math.log(v/price(i-1)), delta=r-mean
      mean+=delta/n
      m2+=delta*(r-mean)
    }
    for(let i=0;i<rows.length;i++){
      const [open,v]=rows[i],time=open+DAY
      if(i && open!==rows[i-1][0]+DAY){
        mode='wait';active=null;base=i;quiet=0
      }
      if(i-base<warm)continue
      const shock=change(i,c.fast)>=c.fastPct-1e-10 || change(i,c.slow)>=c.slowPct-1e-10
      if(shock && (mode!=='range'||outside(i)) && (mode!=='shock'||c.reset)){
        if(active){
          active.end=time
          history.push((time-active.confirmed)/DAY)
        }
        mode='shock';active=null;quiet=0
        continue
      }
      if(mode==='shock'){
        quiet=change(i,1)<c.dailyPct-1e-10?quiet+1:0
        if(quiet<c.quiet)continue
        if(c.netPct && change(i,c.quiet)>c.netPct+1e-10)continue
        if(c.ratio && rms(i,c.quiet)>=rms(i-c.quiet,c.ref)*c.ratio/100)continue
        const first=i-c.quiet+1
        start=rows[first][0]
        active={start,confirmed:time,high:-Infinity,low:Infinity}
        cycles.push(active)
        mode='range'
        mean=m2=0
        for(let j=first;j<i;j++)include(j)
      }
      if(mode!=='range')continue
      include(i)
      const days=(time-start)/DAY
      const pct=100*Math.sqrt(Math.max(0,m2)/(days-2))
      const estimate=forecast(history,(time-active.confirmed)/DAY,time)
      const pt={time,start,days,pct,estimate}
      if(time===active.confirmed)active.initial=estimate
      active.last=pt
      points.push(pt)
    }
    return {points,cycles,mode,quiet,last:active?.last,asOf:rows.length?rows.at(-1)[0]+DAY:0}
  }

  // Daily data is shared, but each chart can use a different parameter set.
  const daily=new Map(), cache=new Map()
  let series=[],asOf=0,retry=0,retryDay=0,pending=false,archivePending=false,archiveRetry=0
  const today=()=>Math.floor(Date.now()/1000/DAY)*DAY
  const settings=p=>valid(p.flow?.vtc)?p.flow.vtc:defaults
  function model(p) {
    const cfg=settings(p),key=JSON.stringify(cfg)
    if(!cache.has(key)){
      if(cache.size>=24)cache.delete(cache.keys().next().value)
      cache.set(key,analyse(series,cfg))
    }
    return cache.get(key)
  }
  function update(bars) {
    let changed=false
    const stop=today()
    for (const {time,close} of bars) {
      if (time<since || time%DAY || time>=stop || !(close>0) || !Number.isFinite(close)) continue
      if (daily.get(time)!==close) {daily.set(time,close);changed=true}
    }
    if (changed) {
      series=[...daily].sort((a,b)=>a[0]-b[0])
      asOf=series.at(-1)[0]+DAY
      cache.clear()
      requestFlow()
    }
  }

  function cached() {
    // At UTC 23:00 the completed hourly bar has the daily closing price.
    const bars=[]
    for (const [t,v] of fsBTC.perp) {
      const time=t-23*3600
      if (time>=since && time%DAY===0 && !daily.has(time)) bars.push({time,close:v[1]})
    }
    update(bars)
  }
  // A small same-origin daily snapshot keeps the training history consistent
  // on intraday charts. Exchange data always takes precedence.
  let seedPending=false,seedRetry=0
  async function seed() {
    if(seedPending || daily.has(since) || Date.now()<seedRetry)return
    seedPending=true
    try {
      const data=await flowJSON('./vtc-history.json?v=1')
      if(data.start!==since || !Array.isArray(data.closes))return
      update(data.closes.map((close,i)=>({time:since+i*DAY,close})).filter(b=>!daily.has(b.time)))
      if(asOf<today())retry=0
    } catch { /* The exchange archive can also supply historical closes. */ }
    finally {seedPending=false;seedRetry=Date.now()+600000}
  }
  async function archive() {
    if(archivePending || Date.now()<archiveRetry || !series.length)return
    archivePending=true
    try {
      for(let i=0;i<3;i++){
        const gap=series.findIndex(([t],j)=>j>0 && t!==series[j-1][0]+DAY)
        const end=series[Math.max(0,gap)][0]
        if(end<=since)break
        const bars=await flowJSON(flowAPI+'klines?symbol=BTCUSDT&interval=1d&limit=1000&endTime='+(end*1000-1))
        const older=bars.map(pk).filter(b=>b.time>=since && b.time<end)
        if(!older.length)break
        update(older)
      }
    } catch { /* Retry later without disturbing the live channel. */ }
    finally {archivePending=false;archiveRetry=Date.now()+600000}
  }
  async function refresh() {
    seed()
    if(asOf<today() && fsBTC.perp.size)cached()
    for (const p of panels) if (p.tf==='1d' && !p.offline && p.candles?.length)
      update(p.candles.filter(c=>c.time>=1567987200 && c.time<p.candles.at(-1).time))
    if (pending)return
    if ((Date.now()<retry && asOf===today()) || (asOf===today() && daily.size>=990)){
      archive()
      return
    }
    if(asOf<today() && retry>Date.now() && retryDay===today())return
    retryDay=today()
    pending=true
    try {
      update(await fetchCandles('1d'))
    } catch { /* flow cache remains usable */ }
    finally {pending=false;retry=Date.now()+(asOf===today()?1800000:60000);requestFlow();archive()}
  }
  const short=t=>date(t).slice(5).replace('-','/')
  const phase = state => !state.asOf?'等待日线':state.mode==='shock'?
    (state.quiet?'震荡待确认':'剧烈波动'):'等待急变'
  function mount(p,cw) {
    const btn=document.createElement('button')
    btn.type='button';btn.className='vtcBadge';btn.title='查看震荡红框、结束日估计和历史误差'
    btn.textContent='VTC · 等待日线'
    btn.onclick=e=>{e.stopPropagation();overview(p)}
    cw.append(btn)
    if(!p.vtcBadge)p.vtcFit=true
    p.vtcBadge=btn
  }

  // Map daily closes onto the chart's actual timestamps, including weekly
  // and variable-length monthly bars. Extrapolate beyond the last real K-line.
  function locator(p) {
    const bars=p.candles, n=bars.length-1, step=tfToSec(p.tf), ts=p.chart.timeScale()
    const scale=ts.options().barSpacing, origin=ts.logicalToCoordinate(n)
    function index(t) {
      if (t<bars[0].time) return (t-bars[0].time)/step
      let l=0,h=n
      while (l<h) {
        const m=Math.ceil((l+h)/2)
        if (bars[m].time<=t) l=m
        else h=m-1
      }
      const u=bars[l].time
      if(l<n) return l+(t-u)/(bars[l+1].time-u)
      if(!p.tf.endsWith('M')) return n+(t-u)/step
      const a=new Date(u*1000), b=new Date(t*1000)
      const months=12*(b.getUTCFullYear()-a.getUTCFullYear())+b.getUTCMonth()-a.getUTCMonth()
      const from=Date.UTC(b.getUTCFullYear(),b.getUTCMonth(),1)/1000
      const end=Date.UTC(b.getUTCFullYear(),b.getUTCMonth()+1,1)/1000
      return n+(months+(t-from)/(end-from))/parseInt(p.tf)
    }
    return t=>origin+(index(t)-n)*scale
  }

  // Leave the observed side open on a live box. Its only right edge
  // is the projected exit, with dashes distinguishing the unobserved days.
  function box(g,l,r,top,bottom,end) {
    g.save()
    g.strokeStyle=dayView?'#d12d42cb':'#ff7687de'
    g.lineWidth=1.35
    g.setLineDash([])
    g.beginPath()
    g.moveTo(r,top);g.lineTo(l,top);g.lineTo(l,bottom);g.lineTo(r,bottom)
    if(end==null)g.closePath()
    g.stroke()
    if(end!=null){
      g.setLineDash([5,3])
      g.beginPath()
      g.moveTo(r,top);g.lineTo(end,top);g.lineTo(end,bottom);g.lineTo(r,bottom)
      g.stroke()
    }
    g.restore()
  }
  function paint(p,g,w,h) {
    const state=model(p)
    const x=locator(p), y=v=>p.candleSeries.priceToCoordinate(v)
    const a=state.last, stale=state.asOf && state.asOf<today(), f=a?.estimate
    if(p.vtcFit && f && !stale) {
      p.vtcFit=false
      if(tfToSec(p.tf)>=3600 && !p.histMode) {
        const ts=p.chart.timeScale(), r=ts.getVisibleLogicalRange()
        const last=p.candles.length-1, span=r?r.to-r.from:0
        const need=(x(f.target)-x(p.candles[last].time))/ts.options().barSpacing
        if(span>0 && r.to>=last-1 && need>0 && (need<span*2 || tfToSec(p.tf)>=DAY) && x(f.target)>w-12) {
          const to=last+need+Math.max(3,(span+need)*.05)
          ts.setVisibleLogicalRange({from:r.from,to})
          requestFlow()
        }
      }
    }
    const txt='VTC '+(stale?'快照 '+short(state.asOf)+' · ':'')+
      (f?'预计 '+short(f.target)+' 结束 · 余 '+f.left+' 天':a?'震荡中 · 样本不足':phase(state))+'  ›'
    if(p.vtcBadge.textContent!==txt)p.vtcBadge.textContent=txt
    if(!state.asOf || y(p.candles.at(-1).close)==null)return
    for(const k of state.cycles) {
      const l=x(k.start), r=x(k.last.time)
      const end=k.last===a && f ? x(f.target) : null
      if(l>w||(end??r)<0)continue
      const top=y(k.high),bottom=y(k.low)
      if(top==null||bottom==null)continue
      box(g,l,r,top,bottom,end)
    }
  }

  function overview(p) {
    const state=model(p), a=state.last, f=a?.estimate, k=state.cycles.at(-1)
    const dlg=byId('vtcDialog'), c=byId('vtcPreview')
    byId('vtcSummary').textContent=(state.asOf?'数据截至 '+date(state.asOf)+' 08:00 · ':'')+
      (a?'已震荡 '+a.days+' 天':phase(state))
    byId('vtcValues').textContent=!a?'':[
      f?'预计结束 '+date(f.target)+' · 余 '+f.left+' 天':'已结束区间不足 5 段，暂不预测',
      f?'历史剩余天数的中间 50% 对应 '+date(f.early)+' 至 '+date(f.late):'',
      '起点 '+date(k.start)+' · 确认 '+date(k.confirmed),
      k.initial?'首次预测结束日 '+date(k.initial.target):'',
      '收盘范围 '+fmt(k.low)+' – '+fmt(k.high)
    ].filter(Boolean).join('\n')
    byId('vtcNote').textContent=(f?'参考 '+f.count+' 段历史震荡。'+(f.tail?
      '同龄样本不足 5 段，退回确认后第 '+f.matchedAge+' 天的剩余时长分布，结果仅供参考。':
      '只统计当时仍在震荡的历史区间，以剩余天数中位数估计结束日。'):'')+
      '按北京时间 08:00 已收盘日线更新。结束日按确认突破的日线收盘时间计算。虚线只延长时间，价格上下界沿用已观察的收盘极值。'
    byId('vtcHistory').textContent=state.cycles.filter(t=>t.end).slice(-10).reverse().map(t=>{
      const error=t.initial?(t.initial.target-t.end)/DAY:null
      return date(t.start)+' 起 · '+date(t.end)+' 退出\n'+(error==null?'当时样本不足':
        '首次预计 '+date(t.initial.target)+' · '+(error===0?'同日':(error<0?'提前 ':'推迟 ')+Math.abs(error)+' 天'))
    }).join('\n\n')||'暂无完整记录'
    c.hidden=!a
    dlg.showModal()
    if(!a)return
    const g=flowContext(c), w=c.clientWidth,h=c.clientHeight
    if(!g)return
    const right=w-12,now=f?12+(right-12)*(a.time-k.start)/(f.target-k.start):right
    box(g,12,now,25,h-25,f?right:null)
    g.fillStyle=dayView?'#354963':'#d3dae6'
    g.textAlign='left';g.fillText(short(k.start)+' 起',12,16)
    g.textAlign='right';g.fillText(f?'预计 '+short(f.target)+' 结束':'截至 '+short(a.time),right,16)
    g.textAlign='center';g.fillText(short(a.time)+' 已收盘',Math.min(w-50,Math.max(50,now)),h-7)
  }
  function configure(p) {
    const host=byId('vtcEditor')
    const form=document.createElement('form')
    form.className='vtcForm'
    const input=(id,label,value,unit,min,max,step)=>`<label>${label}<span><input id="vtc-${id}" name="${id}" type="number" value="${value}" min="${min}" max="${max}" step="${step}" required inputmode="${step===1?'numeric':'decimal'}">${unit}</span></label>`
    const get=id=>form.elements.namedItem(id)
    const controls=groups.map(([title,list],i)=>`<h4>${title}</h4><div class="vtcGrid">${list.map(([key,label,unit,min,max])=>
      input(key,label,defaults[key],unit,min,max,unit==='天'?1:0.1)).join('')}</div><p>${[
      '按已收盘的 BTC 永续 UTC 日线计算涨跌幅绝对值。',
      '回看填 0 可关闭。启用时，急变还需连续突破此前收盘极值，末日达到指定幅度。',
      '净变动从观察期前一天收盘算起。均方根比为观察期与此前对照期的日涨跌均方根之比。净变动或比值填 0 可关闭该限制。'
    ][i]}</p>`).join('')
    form.innerHTML=`<div class="vtcActions"><button type="button" data-preset="fit">恢复拟合默认值</button><button type="button" data-preset="old">原版 3 天</button></div>
      ${controls}
      <label><input type="checkbox" name="reset"> 观察期间再触发急变时重新计天</label>
      <p>确认后回标观察期首日。每次调整都会用相同规则重新识别历史区间，重算预测。</p>
      <div class="vtcActions"><button type="submit">应用到本窗口</button><output aria-live="polite"></output></div>`
    host.replaceChildren(form)
    let dirty=false
    const status=form.querySelector('output')
    const load=o=>{
      for(const [key] of fields)get(key).value=o[key]
      get('reset').checked=!!o.reset
    }
    function read() {
      const o={}
      for(const [key] of fields)o[key]=get(key).valueAsNumber
      o.reset=Number(get('reset').checked)
      if(p.flow.vtc?.knots)o.knots=p.flow.vtc.knots // Preserve legacy settings.
      return o
    }
    const note=()=>{dirty=true;status.textContent='待应用'}
    form.oninput=note
    form.querySelectorAll('button[data-preset]').forEach(btn=>btn.onclick=()=>{
      load(btn.dataset.preset==='fit'?defaults:classic);note()
    })
    load(settings(p))
    const save=()=>{
      const invalid=form.querySelector('input:invalid')
      if(invalid){
        for(let el=invalid;el;el=el.parentElement)if(el.tagName==='DETAILS')el.open=true
        invalid.reportValidity()
        return false
      }
      const o=read()
      if(!valid(o)){
        host.parentElement.open=true
        status.textContent='请检查识别参数'
        status.scrollIntoView({block:'nearest'})
        return false
      }
      if(panels[flowOwner]!==p)return false
      const prior=p.flow.vtc
      p.flow.vtc=o
      try{localStorage['btcStudies3:'+flowOwner]=JSON.stringify(p.flow)}
      catch{p.flow.vtc=prior;status.textContent='本地存储不可用';return false}
      dirty=false
      p.vtcFit=true
      requestFlow()
      status.textContent=p.flow.V?'已应用并保存':'已保存，勾选 VTC 显示'
      return true
    }
    form.noValidate=true
    form.onsubmit=e=>{e.preventDefault();save()}
    byId('flowDone').onclick=()=>{if(!dirty||save())byId('flowDialog').close()}
  }
  return {defaults,classic,configure,analyse,forecast,refresh,cached,mount,paint,overview}
})()
if (typeof module!=='undefined' && module.exports) module.exports=VTC
