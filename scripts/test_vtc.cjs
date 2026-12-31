// node scripts/test_vtc.cjs
const assert=require('node:assert/strict')
const {analyse,defaults,classic,forecast}=require('../vtc.js')
const day=86400
const start=Date.UTC(2020,0,1)/1000
const data=Array.from({length:75},(_,i)=>[start+day*i,i<45?100:120+Math.cos(i)*.15])
const model=analyse(data)
assert.equal(model.cycles[0].start,start+46*day)
assert.equal(model.points[0].time,start+65*day)
assert.equal(analyse(data.slice(0,64)).points.length,0)
assert.equal(analyse(data.slice(0,65)).last.days,19)
assert.equal(analyse(data,{...defaults,quiet:8}).points[0].time,start+54*day)
assert.equal(analyse(data,{...defaults,fastPct:35,slowPct:35}).points.length,0)
assert.equal(model.last.estimate,null)
const single=[...data,[start+75*day,145]]
assert.ok(analyse(single).last)
assert.equal(analyse(single,{...defaults,confirm:1}).mode,'shock')
assert.equal(analyse([...single,[start+76*day,148]]).mode,'shock')
assert.equal(analyse([...data,[start+76*day,119]]).last,undefined)
assert.equal(forecast([1,2,3,4],0,start),null)
const ages=[2,10,20,30,40,50]
assert.equal(forecast(ages,2,start).left,28)
assert.equal(forecast(ages,2,start).count,5)
assert.equal(forecast(ages,51,start).tail,true)
assert.ok(forecast(ages,51,start).target>start)
const seed=require('../vtc-history.json')
const rows=seed.closes.map((v,i)=>[seed.start+i*day,v])
assert.ok(rows.every(([,v])=>Number.isFinite(v)&&v>0))
const a=analyse(rows)
assert.equal(a.cycles.filter(k=>k.end).length,31)
assert.equal(a.last.estimate.count,31)
assert.equal(a.last.estimate.left,36)
assert.equal(a.last.estimate.target,Date.UTC(2027,1,5)/1000)
assert.equal(a.last.estimate.target,a.cycles.at(-1).initial.target)
assert.deepEqual(analyse(rows,{...defaults,boxes:0,knots:[[1,9]]}),a)
assert.ok(analyse(rows,classic).cycles.length>a.cycles.length)
// Replay each daily close in isolation. Any use of the next close, final
// duration, or a later episode during inference changes at least one point.
const byTime=new Map(a.points.map(x=>[x.time,x]))
for(let n=1;n<=rows.length;n++){
  const time=rows[n-1][0]+day
  const live=analyse(rows.slice(0,n)).last
  assert.deepEqual(live,byTime.get(time))
  if(live?.estimate){
    const f=live.estimate
    assert.ok(f.early>time && f.early<=f.target && f.target<=f.late)
  }
}
console.log('VTC passed:',rows.length,'daily prefixes')
