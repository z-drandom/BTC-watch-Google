"""Fetch actual intraday observations, never substitute futures for spot."""
from concurrent.futures import ThreadPoolExecutor
from market_overlays import get, json, OUT, NY, datetime, urllib, math

target=OUT.with_name("intraday.json")
data=json.loads(target.read_text()) if target.exists() else {}
now=int(datetime.now(NY).timestamp())
symbols={'ixic':'^IXIC','dxy':'DX-Y.NYB','copper':'HG=F','cl':'CL=F'}
def collect(key):
    symbol=symbols[key]
    code=urllib.parse.quote(symbol,safe='')
    cache=data.setdefault(key,{})
    cache['symbol']=symbol
    for interval,seconds,days in [('5m',300,30),('1h',3600,180)]:
        old=dict(cache.get(interval,[]))
        span='5d' if old and max(old)>now-4*86400 else ('1mo' if seconds==300 else '6mo')
        for host in ['query1','query2']:
            try:
                url=f'https://{host}.finance.yahoo.com/v8/finance/chart/{code}?interval={interval}&range={span}'
                obj=json.loads(get(url))['chart']['result'][0]
                if obj['meta']['symbol']!=symbol:raise ValueError('symbol')
                rows={}
                for t,v in zip(obj['timestamp'],obj['indicators']['quote'][0]['close']):
                    if not v or not math.isfinite(v) or t%300:continue
                    end=t+seconds
                    if key=='ixic':
                        dt=datetime.fromtimestamp(t,NY)
                        end=min(end,int(dt.replace(hour=16,minute=0,second=0).timestamp()))
                    if t<end<=now:rows[end]=round(v,5)
                if not rows:raise ValueError('empty')
                old.update(rows)
                cache[interval]=sorted((t,v) for t,v in old.items() if t>=now-days*86400)
                print(key,interval,len(cache[interval]),max(rows))
                break
            except Exception as e:print(key,interval,host,str(e)[:90])
with ThreadPoolExecutor(3) as pool:list(pool.map(collect,symbols))
if not any(v.get('5m') or v.get('1h') for v in data.values()):raise RuntimeError('No verified intraday rows')
target.write_text(json.dumps(data,sort_keys=True,allow_nan=False,separators=(',',':'))+'\n')
