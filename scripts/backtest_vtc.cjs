// Run with node scripts/backtest_vtc.cjs. The detector was calibrated on
// hand-drawn historical ranges. This is a temporal replay, not a blind test.
// No feature or training duration from after a forecast enters that forecast.
const {analyse}=require('../vtc.js')
const {start,closes}=require('../vtc-history.json')
const D=86400
const {cycles,points}=analyse(closes.map((p,i)=>[start+i*D,p]))
const episodes=cycles.filter(k=>k.end).map(k=>({
  year:new Date(k.confirmed*1000).getUTCFullYear(),
  duration:(k.end-k.confirmed)/D,
  daily:points.filter(p=>p.start===k.start)
}))
const mean=a=>a.reduce((s,v)=>s+v,0)/a.length
function median(a){
  const s=[...a].sort((x,y)=>x-y)
  return (s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2
}
function oldHorizon(rv){
  const table=[[1.5,116],[1.6,80],[1.7,59],[1.8,46],[2,31],[2.4,19],[3,12]]
  for(let i=1;i<table.length;i++){
    const [x,a]=table[i-1],[y,b]=table[i]
    if(rv<=y)return Math.round(a*(b/a)**Math.max(0,(rv-x)/(y-x)))
  }
  return 12
}
function estimates(p,j,past){
  const durations=past.map(k=>k.duration)
  const age=p.estimate.matchedAge
  const peers=past.filter(k=>k.duration>age)
  const distance=k=>Math.abs(k.daily[age].pct-p.pct)
  const similar=[...peers].sort((a,b)=>distance(a)-distance(b)).slice(0,Math.max(5,Math.ceil(peers.length/2)))
  const residual=a=>Math.round(median(a.map(k=>k.duration-age)))
  return {old:oldHorizon(p.pct)-p.days,fixed60:60-p.days,
    unconditional:Math.round(median(durations)),conditional:p.estimate.left,
    last10:residual(peers.slice(-10)),similarRV:residual(similar)}
}
// Warm up with 8 completed episodes. Give each subsequent episode equal
// weight so a single 223-day post-confirmation phase cannot dominate.
const results=episodes.slice(8).map((k,i)=>{
  const past=episodes.slice(0,i+8)
  const daily=k.daily.map((p,j)=>{
    const predictions=estimates(p,j,past)
    const remaining=k.duration-j
    const actual=p.time+remaining*D
    const hit=p.estimate.early<=actual && actual<=p.estimate.late
    return {errors:Object.fromEntries(Object.entries(predictions).map(([key,value])=>
      [key,Math.abs(remaining-value)])),hit}
  })
  return {year:k.year,daily}
})
const round=x=>+x.toFixed(2)
for(const group of [results.filter(k=>k.year<2025),results.filter(k=>k.year>=2025),results]){
  console.log(group[0].year,group.at(-1).year,group.length,'episodes')
  console.table(Object.keys(group[0].daily[0].errors).map(method=>{
    const first=group.map(k=>k.daily[0].errors[method])
    return {method,initialMAE:round(mean(first)),initialMedian:median(first),
      within7:first.filter(v=>v<=7).length,rollingMAE:round(mean(group.map(k=>mean(k.daily.map(x=>x.errors[method])))))}
  }))
  console.log('Initial middle-50% coverage',group.filter(k=>k.daily[0].hit).length,'/',group.length)
}
