"""Public feeds, deterministic checks and DeepSeek-only editorial review."""
import email.utils
import html
import json
import os
import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.parse import urljoin, urlsplit, parse_qsl, urlencode
import csv, hashlib, math
from concurrent.futures import ThreadPoolExecutor
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
NEWS_JSON = ROOT / "news.json"


UA = "BTCWatchGoogleBot/1.0 (+https://github.com/z-drandom/BTC-watch-Google)"

from news_rules import C, VERSION, report
LOOKBACK_HOURS=C['window_hours']
FEEDS=C['feeds']
P=C['prompts']
DIRECT,MACRO,WORLD,NOISE,UP,DOWN=[re.compile(C['filters'][k],re.I) for k in ('direct','macro','world','noise','up','down')]
CN = timezone(timedelta(hours=8))
NY = ZoneInfo("America/New_York")
ETF = "https://farside.co.uk/btc/"
API = "https://api.deepseek.com/chat/completions"
CN_TEXT = re.compile('[一-龥]')
NUM = re.compile(r'\d+(?:\.\d+)?%?')


def now():
    return time.time_ns() // 1000000


def clean(raw):
    return ' '.join(re.sub('<[^>]*>', ' ', html.unescape(raw or '')).split())


def url(raw):
    try:
        p = urlsplit(raw.strip())
        if p.scheme != 'https' or not p.hostname or p.username or p.password or p.port not in (None,443):
            return ''
        if not re.fullmatch(r'[a-z0-9.-]+',p.hostname):
            return ''
        q = [(k,v) for k,v in parse_qsl(p.query) if not re.match(r'utm_|fbclid|gclid|ref$|source$|.*(?:token|secret|signature|key)',k,re.I)]
        return p._replace(query=urlencode(q),fragment='').geturl()
    except ValueError:
        return ''


def get(u):
    req = urllib.request.Request(u, headers={'User-Agent':UA})
    with urllib.request.urlopen(req,timeout=15) as r:
        if not r.url.startswith('https://'):
            raise ValueError('unsafe redirect')
        b = r.read(5000001)
        if len(b)>5000000:
            raise ValueError('response too large')
        return b


def timestamp(s):
    try:
        d = email.utils.parsedate_to_datetime(s)
    except (ValueError, TypeError):
        d = datetime.fromisoformat(s)
    if d.tzinfo is None:
        raise ValueError('missing zone')
    return int(d.timestamp()*1000)


def rss(feed, start, end):
    tree = ET.fromstring(get(feed['url']))
    nodes = tree.findall('.//{*}item') or tree.findall('.//{*}entry')
    valid, result = 0, []
    for n in nodes:
        def field(k):
            return clean(n.findtext('{*}'+k))
        a = n.find('{*}link')
        link = url((field('link') or (a.get('href','') if a is not None else '')).replace('http://','https://',1))
        title = field('title')
        if not title or not link:
            continue
        try:
            t = timestamp(field('published') or field('pubDate') or field('date'))
        except (ValueError,OverflowError,TypeError):
            continue
        if t>end:
            continue
        valid += 1
        if t<start or NOISE.search(title):
            continue
        desc = (field('description') or field('summary'))[:400]
        if desc.startswith(title):
            desc = desc[len(title):].strip()
        if not (DIRECT.search(title+' '+desc) or MACRO.search(title+' '+desc) or WORLD.search(title+' '+desc)):
            continue
        host,origin = urlsplit(link).hostname, urlsplit(feed['url']).hostname
        if host != origin and not host.endswith('.'+origin.removeprefix('www.')) and host != origin.removeprefix('www.'):
            continue
        agg = host=='news.google.com'
        result.append(dict(title=title[:220],excerpt=desc,source=feed['name'],link=link,time=t,
                           reliability=min(feed['rel'],C['aggregator_cap']) if agg else feed['rel'],
                           kind='聚合转引' if agg else ('官方发布' if feed['tier']=='official' else '媒体报道')))
    if not valid:
        raise ValueError('no dated entries')
    return result


def amount(s):
    s = s.replace(',','').replace('−','-')
    if s.startswith('(') and s.endswith(')'):
        s = '-'+s[1:-1]
    v = float(s)
    if not math.isfinite(v):
        raise ValueError()
    return v


def funds(raw, date):
    # Only closed US sessions; require numeric fund columns and a matching total.
    for row in re.findall(r'<tr\b[^>]*>(.*?)</tr>',raw,re.I|re.S):
        cells = [clean(c) for c in re.findall(r'<t[dh]\b[^>]*>(.*?)</t[dh]>',row,re.I|re.S)]
        if len(cells)<12:
            continue
        try:
            d = datetime.strptime(cells[0],'%d %b %Y').date()
            nums = list(map(amount,cells[1:]))
        except ValueError:
            continue
        if d<date and d.weekday()<5 and abs(sum(nums[:-1])-nums[-1])<=0.11 and any(nums[:-1]):
            yield [d.isoformat(),nums[-1]]


def macro_update(old, end):
    today = datetime.fromtimestamp(end/1000,NY).date()
    macro = dict(old)
    def merge(key, rows):
        vals = {r[0]:r for r in old.get(key,[])}
        for r in rows:
            if r[0]<=today.isoformat() and math.isfinite(r[1]):
                vals[r[0]]=r
        if vals:
            macro[key]=sorted(vals.values())
    def fred(k):
        u='https://fred.stlouisfed.org/graph/fredgraph.csv?id='+k
        try:
            content=get(u)
        except urllib.error.HTTPError:
            alt='https://fred.stlouisfed.org/data/'+k+'.txt'
            raw=get(alt).decode()
            return {d:float(v) for d,v in re.findall(r'(?m)^(\d{4}-\d{2}-\d{2})\s+([\d.]+)\s*$',raw) if v!='.'}
        return {r[0]:float(r[1]) for r in csv.reader(content.decode().splitlines())
                if len(r)==2 and re.fullmatch(r'\d{4}-\d\d-\d\d',r[0]) and r[1] not in ('.','')}
    for key,series in [('rate','DFEDTARL'),('y2','DGS2'),('wal','WALCL'),('etf',''),('dxy','DX-Y.NYB'),('zq','ZQ')]:
        try:
            if key=='etf':
                rows=list(funds(get(ETF).decode(),today))
            elif key in ('dxy','zq'):
                contract='ZQ'+'FGHJKMNQUVXZ'[today.month-1]+str(today.year+1)[-2:]
                symbol=contract+'.CBT' if key=='zq' else series
                body=json.loads(get('https://query1.finance.yahoo.com/v8/finance/chart/'+symbol+'?interval=1d&range=1mo'))['chart']['result'][0]
                if body['meta']['symbol']!=symbol:
                    raise ValueError()
                rows=[]
                for ts,v in zip(body['timestamp'],body['indicators']['quote'][0]['close']):
                    d=datetime.fromtimestamp(ts,NY).date()
                    if v and d<today and d.weekday()<5 and 70<v<150:
                        if key=='dxy':
                            rows.append([d.isoformat(),round(v,3)])
                        elif (today.year,today.month)==(d.year,d.month) and v<=105:
                            rows.append([d.isoformat(),round(100-v,4),contract])
            else:
                values=fred(series)
                if key=='rate':
                    upper=fred('DFEDTARU')
                    values={d:(v+upper[d])/2 for d,v in values.items() if d>=(today-timedelta(days=45)).isoformat() and d in upper and 0<=upper[d]-v<=1}
                rows=[[d,v] for d,v in values.items() if d>=(today-timedelta(days=45)).isoformat()]
            if not rows:
                raise ValueError()
            merge(key,rows)
        except Exception as exc:
            print('::warning::Macro unchanged',key,type(exc).__name__)
    return macro

SYSTEM=P['system']
RUBRIC=P['initial']+'\n本轮执行参数（由程序计算总分）：'+json.dumps({k:C[k] for k in ('importance_weight','component_min','min_score','max_delta','aggregator_cap')})
def ask(instruction, payload):
    key=os.environ.get('DEEPSEEK_API_KEY','').strip()
    if not key:
        raise RuntimeError('DEEPSEEK_API_KEY missing')
    data=dict(model='deepseek-flash',thinking={'type':'disabled'},temperature=0,
              response_format={'type':'json_object'},max_tokens=4800,
              messages=[dict(role='system',content=SYSTEM),dict(role='user',content=instruction+'\n'+json.dumps(payload,ensure_ascii=False))])
    req=urllib.request.Request(API,data=json.dumps(data).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+key})
    for attempt in range(2):
        try:
            with urllib.request.urlopen(req,timeout=75) as resp:
                c=json.load(resp)['choices'][0]
            if c['finish_reason']!='stop':
                raise ValueError('truncated')
            out=json.loads(c['message']['content'])
            if not isinstance(out,dict):
                raise ValueError()
            stage='美国日报' if instruction==P['us'] else '复核' if instruction.startswith(P['review']+'\n'+RUBRIC) else '初评' if instruction.startswith(RUBRIC) else '终审' if instruction.startswith(P['final'].replace('{limit}',str(C['max_publish']))) else '验证'
            if key!='fixture': print('DeepSeek OK', stage, VERSION, hashlib.sha256((SYSTEM+instruction).encode()).hexdigest()[:12])
            return out
        except (OSError,KeyError,ValueError,IndexError,TypeError) as exc:
            if attempt or getattr(exc,'code',0) in (400,401,402,403):
                raise RuntimeError('DeepSeek response unavailable') from None
            time.sleep(3)


def rows(prompt, items, **context):
    result={}
    for attempt in range(2):
        pending={v['id']:v for v in items if v['id'] not in result}
        if not pending:
            break
        task=prompt+' 只审核 items。recent 仅供去重。必须逐个返回以下所有 id，严禁改编号或省略拒绝项：'+str(list(pending))+'。根对象格式 {"rows":[{"id":0,"keep":false}]}。'
        raw=ask(task,dict(items=list(pending.values()),**context))['rows']
        if not isinstance(raw,list):
            raise ValueError('invalid rows')
        for r in raw:
            i=r.get('id')
            if type(i)!=int or i not in pending or i in result or type(r.get('keep'))!=bool:
                raise ValueError('malformed ids')
            result[i]=r
    if set(result)!={v['id'] for v in items}:
        raise ValueError('incomplete batch')
    return result


def zh(s,n,raw):
    if not isinstance(s,str) or not CN_TEXT.search(s) or len(s)>n or re.search(r'[\x00-\x1f<>\[\]#\x60]|https?:|www\.|买入建议|卖出建议',s,re.I):
        return False
    return set(NUM.findall(s.replace(',',''))) <= set(NUM.findall(raw.replace(',','')))


def evidence(r,raw):
    q=r.get('quote')
    return isinstance(q,str) and 6<=len(q)<=300 and q in raw


def valid(r,x):
    raw=x['title']+' '+x['excerpt']
    if not r['keep'] or r.get('category') not in ('btc','world') or not evidence(r,raw):
        return False
    for k,n in [('title',55),('label',18),('summary',150),('reason',90)]:
        if not zh(r.get(k),n,raw):
            return False
    if any(type(r.get(k))!=int or not 0<=r[k]<=100 for k in ('impact','importance')):
        return False
    return type(r.get('bias'))==int and r['bias'] in (-1,0,1)


def review(batch,recent):
    payload=[dict(id=i,source=x['source'],title=x['title'],excerpt=x['excerpt'],date=day(x['time'])) for i,x in enumerate(batch)]
    context=dict(recent=recent)
    if DATE_ONLY:
        context['date_only']=[{k:v for k,v in r.items() if k!='link'} for r in DATE_ONLY]
    first=rows(RUBRIC,payload,**context)
    accepted=[v for v in payload if valid(first[v['id']],batch[v['id']])]
    if not accepted:
        return []
    second=rows(P['review']+'\n'+RUBRIC,accepted,**context)
    result=[]
    for item in accepted:
        i=item['id']
        x,a,b=batch[i],first[i],second[i]
        if not valid(b,x) or a['category']!=b['category'] or a['bias']!=b['bias'] or any(abs(a[k]-b[k])>C['max_delta'] for k in ('impact','importance')):
            continue
        rule=int(bool(UP.search(x['title'])))-int(bool(DOWN.search(x['title'])))
        if b['category']=='btc' and rule*b['bias']<0:
            continue
        imp,impact=[min(a[k],b[k]) for k in ('importance','impact')]
        score=round((imp*C['importance_weight']/100+impact*(100-C['importance_weight'])/100)*x['reliability']/100)
        if score<C["min_score"] or min(imp,impact)<C["component_min"]:
            continue
        event={k:x[k] for k in ('source','link','time','kind','reliability')}
        event.update({k:b[k] for k in ('title','label','summary','reason','bias')})
        event.update(category=b['category'],score=score,importance=imp,impact=impact,stamp=now())
        result.append((event,item))
    return result


def day(t):
    return datetime.fromtimestamp(t/1000,CN).date().isoformat()


def synthesis(pairs, recent):
    if not pairs:
        return [],'本次未筛出通过双重复核的新增事件。'
    items=[dict(id=i,category=e.get('category','btc'),original=x['title'],excerpt=x['excerpt'],title=e['title'],label=e['label'],summary=e['summary'],reason=e['reason'],direction=e['bias']) for i,(e,x) in enumerate(pairs)]
    failures=(ValueError,TypeError,KeyError,RuntimeError)
    try:
        result=ask(P['final'].replace('{limit}',str(C['max_publish'])),dict(items=items,recent=recent))
        ids=result['ids']
        if not isinstance(ids,list) or len(ids)>C['max_publish'] or any(type(i)!=int or not 0<=i<len(items) for i in ids) or len(ids)!=len(set(ids)):
            raise ValueError('invalid review')
        kept=[pairs[i][0] for i in ids]
    except failures as exc:
        print('终审不可用，仅保留双审结果',type(exc).__name__)
        kept=sorted((e for e,_ in pairs),key=lambda e:e['score'],reverse=True)[:C['max_publish']]
        return kept,'本期仅通过双审，终审暂不可用，暂无综合研判。'
    if not kept:
        return [],'本次终审未确认重要新增。'
    facts=[dict(title=e['title'],summary=e['summary']) for e in kept]
    raw=' '.join(e['title']+' '+e['summary'] for e in kept)
    if zh(result.get('view'),180,raw):
        return kept,result['view']
    try:
        retry=ask(P['final'].replace('{limit}',str(len(facts)))+' 只重写view，不改变选定事件。只用中文短句，不引用数字，不超过一百字。',facts)
        if zh(retry.get('view'),180,raw):
            return kept,retry['view']
    except failures as exc:
        print('研判重试失败',type(exc).__name__)
    return kept,'已保留通过终审的新闻，综合研判未通过校验。'


def official_btc(name, start, end):
    from us_daily import fetch
    base=C['us_sources'][name]
    host=urlsplit(base).hostname.removeprefix('www.')
    a,b=[datetime.fromtimestamp(t/1000,NY) for t in (start,end)]
    raw=list(fetch(name,a,b))
    if not raw and name!='国会':
        raise ValueError('empty source')
    events,notes=[],[]
    for link,title,d,body in raw:
        link=url(urljoin(base,link)) if link else ''
        if not link or urlsplit(link).hostname.removeprefix('www.')!=host or not d:
            continue
        title,body=clean(title)[:220],clean(body)[:400]
        text=title+' '+body
        if not title or NOISE.search(title) or not (DIRECT.search(text) or MACRO.search(text) or WORLD.search(text)):
            continue
        if len(d)==10:
            if a.date().isoformat()<d<=b.date().isoformat():
                notes.append(dict(source=name,date=d,title=title,excerpt=body[:160],link=link))
            continue
        try:
            t=timestamp(d)
        except (TypeError,ValueError,OverflowError):
            continue
        if start<=t<=end:
            events.append(dict(source=name,link=link,time=t,kind='官方发布',title=title,excerpt=body,reliability=100))
    return events,notes

def us_btc(name,start,end):
    try:
        events,notes=official_btc(name,start,end)
        status='直连'
    except Exception as e:
        status='直连失败 '+type(e).__name__
        events,notes=[],[]
    # A dated secondary report can be marked only at its own publication time.
    if status!='直连' or notes:
        site=urlsplit(C['us_sources'][name]).hostname.removeprefix('www.')
        search='https://news.google.com/rss/search?'+urlencode(dict(q='site:'+site+' (bitcoin OR stablecoin OR crypto OR "debt ceiling" OR tariffs OR "government shutdown" OR Trump OR energy OR war OR AI)',hl='en-US',gl='US',ceid='US:en'))
        try:
            events.extend(rss(dict(name=name+'（聚合转引）',url=search,tier='finance',rel=60),start,end))
            status+=' / 聚合可读'
        except Exception:
            status+=' / 聚合无可用数据'
    return name,status,events,notes

DATE_ONLY=[]

def collect(end):
    DATE_ONLY.clear()

    start=end-LOOKBACK_HOURS*3600000
    def one(feed):
        try:
            return feed,rss(feed,start,end)
        except Exception as exc:
            print('::warning::',feed['name'],type(exc).__name__)
        host=urlsplit(feed['url']).hostname.removeprefix('www.')
        if host!='news.google.com':
            search='https://news.google.com/rss/search?'+urlencode(dict(q='site:'+host+' (bitcoin OR rates OR inflation OR monetary OR crypto OR employment OR GDP OR CPI)',hl='en-US',gl='US',ceid='US:en'))
            alt=dict(feed,name=feed['name']+'（聚合转引）',tier='aggregate',url=search)
            try:
                return alt,rss(alt,start,end)
            except Exception:
                pass
        return feed,None
    with ThreadPoolExecutor(8) as pool:
        actual,batches=zip(*pool.map(one,FEEDS))
    ok=[f for f,b in zip(actual,batches) if b is not None]
    if len(ok)<C['min_feeds'] or not set(C['required_tiers'])<={x['tier'] for x in ok}:
        raise RuntimeError('insufficient live feeds')
    items=[x for b in batches if b for x in b]
    sources=[f['name'] for f in ok]
    report('RSS 可读 '+str(len(ok))+'/'+str(len(FEEDS))+' · '+'、'.join(sources))
    with ThreadPoolExecutor(5) as pool:
        for name,status,events,notes in pool.map(lambda n:us_btc(n,start,end),C['us_sources']):
            report(f'{name} · {status} · 候选 {len(events)} · 仅日期 {len(notes)}')
            if status.startswith('直连失败'):
                if '聚合可读' in status:
                    sources.append(name+'（聚合转引）')
            else:
                sources.append(name)
            items.extend(events)
            DATE_ONLY.extend(notes[:3])
    return items,sources


def fingerprint(x):
    return hashlib.sha256((x['link']+'|'+x['title']+'|'+x['excerpt']).encode()).hexdigest()


def balanced(pool,limit):
    # Routing only. Both independent reviewers decide the final category.
    groups=[[],[]]
    for x in pool:
        t=x['title']
        groups[int(bool(WORLD.search(t) and not DIRECT.search(t)))].append(x)
    return [g[i] for i in range(max(map(len,groups))) for g in groups if i<len(g)][:limit]

def run():
    end=now()
    feed=json.loads(NEWS_JSON.read_text())
    old=feed['events']
    if timestamp(feed['updatedAt'])>end:
        raise ValueError('clock regression')
    pool,sources=collect(end)
    previous={url(e['link']) for e in old}
    recent=[x['title'] for x in sorted(old,key=lambda x:x['time'],reverse=True)[:40]]
    checked={k:t for k,t in feed.get('screened',{}).items() if feed.get('rulesVersion')==VERSION and t>=end-LOOKBACK_HOURS*3600000}
    pool.sort(key=lambda x:(x['kind']=='官方发布',bool(DIRECT.search(x['title'])),x['reliability'],x['time']),reverse=True)
    pending=[]
    titles=set()
    for x in pool:
        key=re.sub(r'\W','',x['title'].casefold())
        if x['link'] in previous or key in titles or fingerprint(x) in checked:
            continue
        pending.append(x)
        previous.add(x['link'])
        titles.add(key)
    pairs=[]
    pending=balanced(pending,C['max_candidates'])
    for i in range(0,len(pending),C['batch']):
        batch=pending[i:i+C['batch']]
        pairs.extend(review(batch,recent))
        checked.update({fingerprint(x):x['time'] for x in batch})
    unique={(day(e['time']),e['title']) for e in old}
    distinct=[]
    for e,x in pairs:
        k=day(e['time']),e['title']
        if k not in unique:
            distinct.append((e,x))
            unique.add(k)
    events,views=[],[]
    counts={}
    for category,label in [('btc','比特币'),('world','美股与全球要闻')]:
        subset=[pair for pair in distinct if pair[0]['category']==category]
        kept,summary=synthesis(subset,[e['title'] for e in events]+recent)
        events.extend(kept)
        counts[category]=len(kept)
        views.append(label+'｜'+summary)
    view='\n'.join(views)
    feed['categoryCounts']=counts
    report(f'分栏入选 {counts}')
    report(f'双类送审 {len(pending)} · 双审通过 {len(pairs)} · 保留 {len(events)}')
    keys={(day(x['time']),x['title']) for x in old}
    for x in events:
        key=day(x['time']),x['title']
        if key in keys:
            raise ValueError('duplicate final')
        keys.add(key)
    macro=macro_update(feed['macro'],end)
    if pending:
        feed['assessmentTime']=datetime.fromtimestamp(end/1000,CN).isoformat()
    elif 'assessmentTime' not in feed:
        feed['assessmentTime']=feed['updatedAt']
    if events:
        feed['assessmentAt']=datetime.fromtimestamp(end/1000,CN).isoformat()
        feed['lastAnalysis']=view
    feed.update(events=sorted(old+events,key=lambda e:e['time'],reverse=True),
                rulesVersion=VERSION,macro=macro,dateOnlySources=DATE_ONLY,screened=checked,sourcesChecked=sources,assessment=(view if pending else feed.get('assessment','本轮无新增候选。')),
                updatedAt=datetime.fromtimestamp(end/1000,CN).isoformat(timespec='milliseconds'))
    tmp=NEWS_JSON.with_suffix('.tmp')
    tmp.write_text(json.dumps(feed,ensure_ascii=False,indent=2,allow_nan=False)+'\n')
    tmp.replace(NEWS_JSON)
    print('Feeds/candidates/approved:',len(sources),len(pending),len(events))
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as fp:
            print('## 双类新闻 · '+feed['updatedAt'],view,sep='\n\n',file=fp)
            for e in events:
                print('-',e['title'],e['score'],file=fp)


if __name__=='__main__':
    run()
