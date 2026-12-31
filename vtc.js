// BTC volatility time channel. All times are UTC epoch seconds.
// A sample is available at the END of a daily candle, never at its open.
const VTC = (() => {
  'use strict'
  const DAY = 86400
  const knots = [[1.5,116],[1.6,80],[1.7,59],[1.8,46],[2,31],[2.4,19],[3,12]]
  const date = t => new Date(t * 1000).toISOString().slice(0,10)

  function horizon(pct,table=knots) {
    if (!Number.isFinite(pct) || pct < 0) throw RangeError('Invalid RV')
    for (let i=1; i<table.length; i++) {
      const [lo,a] = table[i-1], [hi,b] = table[i]
      if (pct <= hi) {
        const weight = Math.max(0, (pct-lo)/(hi-lo))
        return Math.round(a * Math.pow(b/a, weight))
      }
    }
    return table.at(-1)[1]
  }

  function projection(start, days, pct, table=knots) {
    const total = horizon(pct,table)
    return {total, target:start + total*DAY, left:total-days, limited:pct<table[0][0] || pct>table.at(-1)[0]}
  }

  // Times are UTC candle opens. These parameters were calibrated on the
  // marked intervals. Box dates never participate in the detector.
  const defaults = Object.freeze({
    fast:10, fastPct:10.5, slow:12, slowPct:11.5,
    quiet:19, dailyPct:12, netPct:4, ratio:100, ref:19,
    lookback:40, buffer:0.5, confirm:2, reset:0, boxes:1
  })
  const classic = Object.freeze({...defaults,fast:3,fastPct:8,slow:7,slowPct:10,
    quiet:3,dailyPct:3,netPct:0,ref:3,lookback:0,buffer:0,confirm:1,reset:1,boxes:0})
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
      (!o.knots || (Array.isArray(o.knots) && o.knots.length===knots.length &&
        o.knots.every((row,i,t)=>Array.isArray(row) && Number.isFinite(row[0]) && row[0]>=.01 && row[0]<=100 &&
          Number.isInteger(row[1]) && row[1]>=1 && row[1]<=3650 &&
          (!i || (row[0]>t[i-1][0] && row[1]<t[i-1][1]))))) &&
      [0,1].includes(o.reset) && [0,1].includes(o.boxes)
  }
  function analyse(rows,rule=defaults) {
    const c=valid(rule)?rule:defaults
    const points=[],signals=[],cycles=[]
    let mode='wait',base=0,start,quiet=0,logSum,mean,m2,active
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
      logSum+=Math.log(v)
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
        if(mode!=='shock')signals.push({time,price:v,label:'急变'})
        if(active)active.end=time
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
        signals.push({time,price:v,label:'震荡'})
        mode='range'
        logSum=mean=m2=0
        for(let j=first;j<i;j++)include(j)
      }
      if(mode!=='range')continue
      include(i)
      const days=(time-start)/DAY
      const pct=100*Math.sqrt(Math.max(0,m2)/(days-2)),mid=Math.exp(logSum/days)
      const pt={time,start,days,mid,pct,hi:mid*(1+pct/100),lo:mid*(1-pct/100),
                ...projection(start,days,pct,c.knots)}
      active.last=pt
      points.push(pt)
    }
    return {points,signals,cycles,mode,quiet,last:active?.last,asOf:rows.length?rows.at(-1)[0]+DAY:0}
  }

  // Daily data is shared, but each chart can use a different parameter set.
  const daily=new Map(), cache=new Map()
  let series=[],asOf=0,retry=0,pending=false,archivePending=false,archiveRetry=0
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
      if (time%DAY || time>=stop || !(close>0) || !Number.isFinite(close)) continue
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
      if (time%DAY===0 && !daily.has(time)) bars.push({time,close:v[1]})
    }
    update(bars)
  }
  async function archive() {
    if(archivePending || Date.now()<archiveRetry || !series.length)return
    archivePending=true
    try {
      const since=Date.UTC(2020,0,1)/1000
      for(let i=0;i<3 && series[0][0]>since;i++){
        const end=series[0][0]
        const bars=await flowJSON(flowAPI+'klines?symbol=BTCUSDT&interval=1d&limit=1000&endTime='+(end*1000-1))
        const older=bars.map(pk).filter(b=>b.time>=since && b.time<end)
        if(!older.length)break
        update(older)
      }
    } catch { /* Retry later without disturbing the live channel. */ }
    finally {archivePending=false;archiveRetry=Date.now()+600000}
  }
  async function refresh() {
    if(asOf<today() && fsBTC.perp.size)cached()
    for (const p of panels) if (p.tf==='1d' && !p.offline && p.candles?.length)
      update(p.candles.filter(c=>c.time>=1567987200 && c.time<p.candles.at(-1).time))
    if (pending || Date.now()<retry || (asOf===today() && daily.size>=990)) {if(!pending)archive();return}
    pending=true
    try {
      update(await fetchCandles('1d'))
    } catch { /* flow cache remains usable */ }
    finally {pending=false;retry=Date.now()+(asOf===today()?1800000:60000);requestFlow();archive()}
  }
  const remaining = d => d>0?'余 '+d+' 天':d===0?'今日到期':'已过 '+(-d)+' 天'
  const label = a => date(a.target).slice(5).replace('-','/')+' · '+remaining(a.left)
  const phase = state => !state.asOf?'等待日线':state.mode==='shock'?
    (state.quiet?'震荡待确认':'剧烈波动'):'等待急变'
  function mount(p,cw) {
    const btn=document.createElement('button')
    btn.type='button';btn.className='vtcBadge';btn.title='查看波动时间通道全景和历史记录'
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

  function line(g,path,color,width=1,dash=[]) {
    if (!path.length) return
    g.beginPath();g.setLineDash(dash);g.strokeStyle=color;g.lineWidth=width
    for (const [x,y] of path) {
      if (Number.isFinite(x)&&Number.isFinite(y)) g.lineTo(x,y)
    }
    g.stroke();g.setLineDash([])
  }
  function colors() {
    return dayView?['#007a82','#7141c6','#be5100']:['#46d9d2','#c8a0ff','#ffbb65']
  }
  function channel(g,pts,x,y) {
    const [ink,center]=colors()
    const path=k=>pts.map(a=>[x(a.time),y(a[k])])
    const hi=path('hi'),lo=path('lo')
    g.beginPath()
    for(const [u,v] of [...hi,...lo.slice().reverse()])g.lineTo(u,v)
    g.fillStyle=ink+'12';g.fill()
    line(g,hi,ink,1.5);line(g,lo,ink,1.5);line(g,path('mid'),center,1.2,[5,3])
  }
  function horn(g,a,x,y,w,h) {
    const [ink,center,accent]=colors(), at=x(a.target), now=x(a.time)
    if(a.left>0) {
      for (const k of ['hi','mid','lo']) line(g,[[now,y(a[k])],[at,y(a[k])]],k==='mid'?center:ink,1.3,[4,4])
    }
    if(at<0 || at>w)return
    const extent=Math.max(12,Math.min(46,Math.abs(x(a.target+3*DAY)-at)))
    const sign=y(a.mid*1.001)<y(a.mid)?-1:1
    for (const side of [1,-1]) {
      const start=y(side>0?a.hi:a.lo)
      const rise=Math.max(13,Math.min(h*.28,Math.abs(y(a.hi)-y(a.lo))*1.15))
      const path=Array.from({length:19},(_,i)=>[at+extent*i/18,start+sign*side*rise*(i/18)**2])
      line(g,path,accent,2)
    }
    line(g,[[at,20],[at,h]],accent,1,[2,4])
    g.fillStyle=accent;g.font='bold 11px system-ui'
    const txt=(a.left<0?'已过 ':'预计 ')+date(a.target).slice(5)
    const len=g.measureText(txt).width
    g.fillText(txt,Math.max(3,at+len+5>w?at-len-5:at+4),15)
  }

  function paint(p,g,w,h) {
    const state=model(p)
    const x=locator(p), y=v=>p.candleSeries.priceToCoordinate(v)
    const a=state.last, stale=state.asOf && state.asOf<today()
    // Reserve real time-axis space once, without moving a user's historical view.
    // On a very fine interval the full horizon is available via the badge.
    if(p.vtcFit && state.asOf && !stale) {
      p.vtcFit=false
      if(a && a.left>0 && tfToSec(p.tf)>=3600 && !p.histMode) {
        const ts=p.chart.timeScale(), r=ts.getVisibleLogicalRange()
        const last=p.candles.length-1, span=r.to-r.from
        const need=(x(a.target)-x(p.candles[last].time))/ts.options().barSpacing
        if(r.to>=last-1 && need>0 && (need<span*.85 || tfToSec(p.tf)>=DAY) && x(a.target)>w-58) {
          const to=last+need+Math.max(6,(span+need)*Math.min(.23,64/w))
          ts.setVisibleLogicalRange({from:r.from,to})
          requestFlow()
        }
      }
    }
    const txt='VTC '+(stale?'快照 '+date(state.asOf-DAY).slice(5)+' · ':'')+
      (a?a.pct.toFixed(2)+'%'+(a.limited?'*':'')+' · '+label(a):phase(state))+'  ›'
    if(p.vtcBadge.textContent!==txt)p.vtcBadge.textContent=txt
    if(!state.asOf || y(p.candles.at(-1).close)==null)return
    g.save()
    if(settings(p).boxes) {
      g.save()
      g.lineWidth=1
      g.strokeStyle=dayView?'#d5364bb8':'#ff788bc2'
      for(const k of state.cycles) {
        const l=x(k.start), r=x(k.last.time)
        if(l>w||r<0)continue
        const top=y(k.high),bottom=y(k.low)
        if(top==null||bottom==null)continue
        g.strokeRect(l,top,r-l,bottom-top)
        const u=x(k.confirmed)
        line(g,[[u,top],[u,bottom]],g.strokeStyle,1,[2,3])
      }
      g.restore()
    }
    const pts=state.points
    let segment=[]
    for(let i=0;i<pts.length;i++) {
      const b=pts[i]
      if(segment.length && segment.at(-1).start!==b.start) {
        channel(g,segment,x,y);segment=[]
      }
      if(pts[i+1] && x(pts[i+1].time)<0)continue
      segment.push(b)
      if(x(b.time)>w)break
    }
    if(segment.length)channel(g,segment,x,y)
    if(a)horn(g,a,x,y,w,h)
    let edge=-100
    for(const s of state.signals) {
      const u=x(s.time)
      if(u<0 || u>w || u<edge)continue
      const v=Math.max(30,Math.min(h-18,y(s.price)))
      g.fillStyle=colors()[s.label==='急变'?2:0]
      g.beginPath();g.arc(u,v,3,0,Math.PI*2);g.fill()
      g.font='bold 11px system-ui';g.fillText(s.label,Math.min(w-26,u+4),v-5)
      edge=u+33
    }
    g.restore()
  }

  function overview(p) {
    const state=model(p)
    const dlg=byId('vtcDialog'), a=state.last, c=byId('vtcPreview')
    byId('vtcSummary').textContent=(state.asOf?'截至 '+date(state.asOf-DAY)+' UTC 日线收盘 · ':'')+
      (a?'震荡 '+a.days+' 天 · 日波动率 '+a.pct.toFixed(2)+'% · '+remaining(a.left):phase(state))
    byId('vtcValues').textContent=a?'起点 '+date(a.start)+' ＋ '+a.total+' 天 → '+date(a.target)+
      (a.limited?'（表外按边界值）':'')+'\n上轨 '+fmt(a.hi)+'　中轨 '+fmt(a.mid)+'　下轨 '+fmt(a.lo):''
    byId('vtcHistory').textContent=state.cycles.filter(k=>k.end).slice(-10).reverse().map(k=>
      date(k.start)+' 起 · '+date(k.confirmed-DAY).slice(5)+' 确认 · '+date(k.end-DAY)+' 急变　末次估计 '+date(k.last.target)).join('\n')||'暂无完整记录'
    byId('vtcTable').textContent=(settings(p).knots||knots).map(([v,d])=>v+'% → '+d+' 天').join('　')
    byId('vtcNote').textContent=(settings(p).boxes?'红框回标已确认的震荡区间，框内竖虚线标记确认时间。上下边界为区间收盘极值。':'')+(a?'本轮从 '+date(a.start)+' 起算，于 '+date(state.cycles.at(-1).confirmed-DAY)+' 日线收盘后确认。':'')
    c.hidden=!a
    dlg.showModal()
    if(!a)return
    const g=flowContext(c), w=c.clientWidth,h=c.clientHeight-22
    if(!g)return
    const pts=state.points.filter(pt=>pt.start===a.start)
    const lo=Math.min(...pts.map(pt=>pt.lo)),hi=Math.max(...pts.map(pt=>pt.hi))
    const x=t=>8+(t-a.start)/(Math.max(a.target,a.time)-a.start)*(w-62)
    const y=v=>h/2+((lo+hi)/2-v)/Math.max(hi-lo,1)*h*.48
    channel(g,pts,x,y)
    horn(g,a,x,y,w,h)
    line(g,[[x(a.time),22],[x(a.time),h]],colors()[1],1,[3,3])
    g.fillStyle=colors()[1];g.fillText('最新',x(a.time)-10,h+14)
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
      <label><input type="checkbox" name="boxes"> 红框回标震荡区间，竖虚线标记确认日</label>
      <details><summary>调整波动率与等待天数</summary>
        <p>日波动率递增，天数递减。超出表格范围时取边界值。</p>
        ${knots.map(([v,d],i)=>'<div class="vtcGrid">'+input('rv'+i,'日波动率',v,'%',.01,100,.01)+input('day'+i,'等待',d,'天',1,3650,1)+'</div>').join('')}
      </details>
      <p>起点取观察期首日。区间对数收益率按样本标准差计算，不年化。确认后才显示通道。</p>
      <div class="vtcActions"><button type="submit">应用到本窗口</button><output aria-live="polite"></output></div>`
    host.replaceChildren(form)
    let dirty=false
    const status=form.querySelector('output')
    const load=o=>{
      for(const [key] of fields)get(key).value=o[key]
      for(const k of ['boxes','reset'])get(k).checked=!!o[k]
      ;(o.knots||knots).forEach(([v,d],i)=>{get('rv'+i).value=v;get('day'+i).value=d})
    }
    function read() {
      const o={}
      for(const [key] of fields)o[key]=get(key).valueAsNumber
      for(const k of ['boxes','reset'])o[k]=Number(get(k).checked)
      o.knots=knots.map((_,i)=>[get('rv'+i).valueAsNumber,get('day'+i).valueAsNumber])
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
        form.querySelector('details').open=true
        status.textContent='波动率须递增，天数须递减'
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
  return {defaults,classic,configure,analyse,projection,horizon,refresh,cached,mount,paint,overview}
})()
if (typeof module!=='undefined' && module.exports) module.exports=VTC
