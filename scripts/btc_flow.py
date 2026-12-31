"""Cache public BTCUSDT spot/UM flows, OI and depth bands. No secrets."""
import csv, io, json, math, urllib.request, zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

sym = 'BTCUSDT'
today = datetime.now(timezone.utc).date()
out = Path('btc-flow.json')
old = json.loads(out.read_text()) if out.exists() else {}
if old.get('version')!=2:old.pop('book',None)
series = {k:dict(old.get(k, [])) for k in ('spot','perp','oi','book')}
def timestamp(t):
    if '-' in t:
        return int(datetime.fromisoformat(t).replace(tzinfo=timezone.utc).timestamp())
    n = int(t)
    return n//(1000000 if n>10**15 else 1000 if n>10**12 else 1)

def read(job):
    key,period,day = job
    base = 'spot' if key=='spot' else 'futures/um'
    kind = {'oi':'metrics','book':'bookDepth'}.get(key,'klines')
    part = '1h/' if kind=='klines' else ''
    name = sym+'-'+(part[:-1] or kind)+'-'+day+'.zip'
    url = f'https://data.binance.vision/data/{base}/{period}/{kind}/{sym}/{part}{name}'
    try:
        with urllib.request.urlopen(url,timeout=15) as response:
            z = zipfile.ZipFile(io.BytesIO(response.read(12000000)))
        if z.infolist()[0].file_size>75000000: raise ValueError('size')
        rows = csv.reader(io.TextIOWrapper(z.open(z.namelist()[0]),encoding='utf-8-sig'))
        data={}
        for row in rows:
            if not row or not row[0][:1].isdigit():continue
            t=timestamp(row[0])
            if not day==datetime.fromtimestamp(t,timezone.utc).strftime('%Y-%m' if period=='monthly' else '%Y-%m-%d'):continue
            if kind=='klines':
                price,vol,buy=map(float,(row[4],row[5],row[9]))
                if price>0 and 0<=buy<=vol:data[t]=[round(2*buy-vol,6),price]
            elif key=='oi':
                if row[1]==sym and 0<float(row[2])<1e7:data[t]=float(row[2])
            else:
                band=float(row[1])
                if abs(band) in (.2,.4,.6,.8,1,2,3,4,5) and float(row[2])>=0:
                    data.setdefault(t//900*900,{}).setdefault(t,{})[band]=round(float(row[2]),3),float(row[3])
        if key=='book':
            depth={}
            for group in data.values():
                t=max(group)
                levels=group[t]
                if not all(k in levels and levels[k][0]>0 for k in (-0.2,0.2)):continue
                mid=sum(levels[k][1]/levels[k][0] for k in (-0.2,0.2))/2
                if 1000<mid<10000000:depth[t]=[round(mid,2),sorted((k,v[0]) for k,v in levels.items())]
            data=depth
        return key,data
    except Exception as ex:
        print(name,str(ex)[:90])
        return key,{}

def midnight(d):return int(datetime.combine(d,datetime.min.time(),tzinfo=timezone.utc).timestamp())
jobs=[]
for key in series:
    days={'oi':90,'book':14}.get(key,400)
    series[key]={t:v for t,v in series[key].items() if t>=midnight(today-timedelta(days=days))}
    if key in ('spot','perp'):
        month=today.replace(day=1)
        for j in range(13):
            prev=(month-timedelta(days=1)).replace(day=1)
            if midnight(month)-midnight(prev)>sum(midnight(prev)<=t<midnight(month) for t in series[key])*3600:
                jobs.append((key,'monthly',prev.strftime('%Y-%m')))
            month=prev
        days=today.day+6
    for n in range(1,days+1):
        day=today-timedelta(days=n)
        t=midnight(day)
        if not any(t<=x<t+86400 for x in series[key]):
            jobs.append((key,'daily',str(day)))
with ThreadPoolExecutor(5) as pool:
    for key,rows in pool.map(read,jobs):series[key].update(rows)
for key,rows in series.items():print(key,len(rows),max(rows,default=None))
if series["book"] and any(series.values()):
    out.write_text(json.dumps(dict(version=2,**{k:sorted(v.items()) for k,v in series.items()}),allow_nan=False,separators=(',',':'))+'\n')
if not all(series.values()): raise RuntimeError('Partial Binance archive coverage')
