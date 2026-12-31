// BTC volatility time channel. All times are UTC epoch seconds.
// A sample is available at the END of a daily candle, never at its open.
const VTC = (() => {
  'use strict'
  const DAY = 86400
  const knots = [[1.5,116],[1.6,80],[1.7,59],[1.8,46],[2,31],[2.4,19],[3,12]]
  const date = t => new Date(t * 1000).toISOString().slice(0,10)

  function horizon(pct) {
    if (!Number.isFinite(pct) || pct < 0) throw RangeError('Invalid RV')
    for (let i=1; i<knots.length; i++) {
      const [lo,a] = knots[i-1], [hi,b] = knots[i]
      if (pct <= hi) {
        const weight = Math.max(0, (pct-lo)/(hi-lo))
        return Math.round(a * Math.pow(b/a, weight))
      }
    }
    return knots.at(-1)[1]
  }

  function projection(start, days, pct) {
    const total = horizon(pct)
    return {total, target:start + total*DAY, left:total-days, limited:pct<1.5 || pct>3}
  }

  // Input is a chronological sequence of [daily open timestamp, final close].
  function analyse(rows) {
    const points = [], signals = [], cycles = []
    let mode = 'wait', base = 0, start, quiet = 0, logSum, mean, m2, active
    const change = (i,n) => Math.abs(rows[i][1]/rows[i-n][1]-1)
    const rms3 = i => Math.hypot(change(i,1),change(i-1,1),change(i-2,1))
    for (let i=0; i<rows.length; i++) {
      const [open,price] = rows[i], time = open + DAY
      if (i && open !== rows[i-1][0]+DAY) {
        mode='wait'; active=null; base=i; quiet=0
      }
      if (i-base<7) continue
      const shock = change(i,3)>=.08-1e-12 || change(i,7)>=.10-1e-12
      if (shock) {
        if (mode!=='shock') signals.push({time,price,label:'急变'})
        if (active) active.end=time
        mode='shock'; active=null; quiet=0
        continue
      }
      if (mode==='shock') {
        quiet=change(i,1)<.03-1e-12 ? quiet+1 : 0
        if (quiet<3 || rms3(i)>=rms3(i-3)) continue
        // Anchor to the first calm day. Only publish on the third close.
        start=rows[i-2][0]
        active={start,confirmed:time}
        cycles.push(active)
        signals.push({time,price,label:'震荡'})
        mode='range'
        logSum=Math.log(rows[i-2][1])+Math.log(rows[i-1][1])
        mean=Math.log(rows[i-1][1]/rows[i-2][1])
        m2=0
      }
      if (mode!=='range') continue
      const days=(time-start)/DAY, n=days-1
      const r=Math.log(price/rows[i-1][1]), delta=r-mean
      mean+=delta/n
      m2+=delta*(r-mean)
      logSum+=Math.log(price)
      const pct=100*Math.sqrt(Math.max(0,m2)/(n-1)), mid=Math.exp(logSum/days)
      const pt={time,start,days,mid,pct,hi:mid*(1+pct/100),lo:mid*(1-pct/100),
                ...projection(start,days,pct)}
      active.last=pt
      points.push(pt)
    }
    return {points,signals,cycles,mode,quiet,last:active?.last,asOf:rows.length?rows.at(-1)[0]+DAY:0}
  }

  const daily=new Map()
  let state=analyse([]), retry=0, pending=false
  const today=()=>Math.floor(Date.now()/1000/DAY)*DAY
  function update(bars) {
    let changed=false
    const stop=today()
    for (const {time,close} of bars) {
      if (time%DAY || time>=stop || !(close>0) || !Number.isFinite(close)) continue
      if (daily.get(time)!==close) {daily.set(time,close);changed=true}
    }
    if (changed) {
      state=analyse([...daily].sort((a,b)=>a[0]-b[0]))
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
  async function refresh() {
    if(state.asOf<today() && fsBTC.perp.size)cached()
    for (const p of panels) if (p.tf==='1d' && !p.offline && p.candles?.length)
      update(p.candles.filter(c=>c.time>=1567987200 && c.time<p.candles.at(-1).time))
    if (pending || Date.now()<retry || (state.asOf===today() && daily.size>=990)) return
    pending=true
    try {
      update(await fetchCandles('1d'))
    } catch { /* flow cache remains usable */ }
    finally {pending=false;retry=Date.now()+(state.asOf===today()?1800000:60000);requestFlow()}
  }
  const remaining = d => d>0?'余 '+d+' 天':d===0?'今日到期':'已过 '+(-d)+' 天'
  const label = a => date(a.target).slice(5).replace('-','/')+' · '+remaining(a.left)
  const phase = () => !state.asOf?'等待日线':state.mode==='shock'?
    (state.quiet?'震荡待确认':'剧烈波动'):'等待急变'
  function mount(p,cw) {
    const btn=document.createElement('button')
    btn.type='button';btn.className='vtcBadge';btn.title='查看波动时间通道全景和历史记录'
    btn.textContent='VTC · 等待日线'
    btn.onclick=e=>{e.stopPropagation();overview()}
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
      (a?a.pct.toFixed(2)+'%'+(a.limited?'*':'')+' · '+label(a):phase())+'  ›'
    if(p.vtcBadge.textContent!==txt)p.vtcBadge.textContent=txt
    if(!state.asOf || y(p.candles.at(-1).close)==null)return
    g.save()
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

  function overview() {
    const dlg=byId('vtcDialog'), a=state.last, c=byId('vtcPreview')
    byId('vtcSummary').textContent=(state.asOf?'截至 '+date(state.asOf-DAY)+' UTC 日线收盘 · ':'')+
      (a?'震荡 '+a.days+' 天 · 日波动率 '+a.pct.toFixed(2)+'% · '+remaining(a.left):phase())
    byId('vtcValues').textContent=a?'起点 '+date(a.start)+' ＋ '+a.total+' 天 → '+date(a.target)+
      (a.limited?'（表外按边界值）':'')+'\n上轨 '+fmt(a.hi)+'　中轨 '+fmt(a.mid)+'　下轨 '+fmt(a.lo):''
    byId('vtcHistory').textContent=state.cycles.filter(k=>k.end).slice(-10).reverse().map(k=>
      date(k.start)+' → '+date(k.end-DAY)+' 急变　末次估计 '+date(k.last.target)).join('\n')||'暂无完整记录'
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
  return {analyse,projection,horizon,refresh,cached,mount,paint,overview}
})()
if (typeof module!=='undefined' && module.exports) module.exports=VTC
