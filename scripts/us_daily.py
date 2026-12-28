"""Public-source US news. No trading inputs or private data."""
import json, re, os
from datetime import datetime,timedelta
from urllib.parse import urljoin,urlsplit,urlencode
import xml.etree.ElementTree as ET
from fetch_news import CN, NY, ROOT, get, url, clean, timestamp, ask, zh, evidence

from news_rules import C, VERSION
SITES=C['us_sources']
TYPES=dict(HR='house-bill',S='senate-bill',HRES='house-resolution',SRES='senate-resolution',
           HJRES='house-joint-resolution',SJRES='senate-joint-resolution',
           HCONRES='house-concurrent-resolution',SCONRES='senate-concurrent-resolution')


def fetch(name,start,end):
    base=SITES[name]
    if name=='国会':
        q=urlencode(dict(format='json',limit=250,sort='updateDate desc',
            fromDateTime=start.astimezone(NY).strftime('%Y-%m-%dT00:00:00Z'),
            api_key=os.environ.get('CONGRESS_API_KEY') or 'DEMO_KEY'))
        obj=json.loads(get('https://api.congress.gov/v3/bill?'+q))
        for offset in range(250,min(1000,obj['pagination']['count']),250):
            try:
                page=json.loads(get('https://api.congress.gov/v3/bill?'+q+'&offset='+str(offset)))
                obj['bills'].extend(page['bills'])
            except Exception:
                break
        for b in obj['bills']:
            t=b['type'].upper()
            if t not in TYPES or not b.get('latestAction'):
                continue
            a=b['latestAction']
            u=base+f"bill/{int(b['congress'])}th-congress/{TYPES[t]}/{int(b['number'])}/all-actions"
            yield u,b['title'],a['actionDate'],a['text']
        if obj['pagination']['count']>len(obj['bills']):
            yield None,None,None,None
        return
    raw=get(base).decode('utf-8')
    if name in ('CBO','众院议长'):
        for n in ET.fromstring(raw).findall('.//item'):
            yield n.findtext('link'),n.findtext('title'),n.findtext('pubDate'),n.findtext('description')
    elif name=='白宫':
        for u,t,d in re.findall(r'<h2[^>]*wp-block-post-title[^>]*>\s*<a href="([^"]+)"[^>]*>(.*?)</a></h2>.{0,600}?<time datetime="([^"]+)"',raw,re.S):
            yield u,t,d,''
    else:
        for u,t,d,b in re.findall(r'<a href="(/media/press-releases/[^"]+)">(.*?)</a></div>.{0,400}?class="col-auto">([^<]+)</div>.{0,500}?evo-press-release__body">(.*?)</div>',raw,re.S):
            yield u,t,datetime.strptime(d.strip(),'%B %d, %Y').date().isoformat(),b


def collect_us(end):
    start=end-timedelta(hours=C['us_hours'])
    items,missing,seen=[],[],set()
    for name,base in SITES.items():
        try:
            records=list(fetch(name,start,end))
            if not records and name!='国会':
                raise ValueError()
            for u,t,d,b in records:
                if not u:
                    missing.append(name+'部分条目未返回')
                    continue
                u=url(urljoin(base,u))
                if not u or urlsplit(u).hostname.removeprefix('www.')!=urlsplit(base).hostname.removeprefix('www.') or u in seen:
                    continue
                if len(d)==10:
                    # Never assign midnight to an undated-intraday action.
                    if not start.astimezone(NY).date().isoformat()<=d<=end.astimezone(NY).date().isoformat():
                        continue
                    if start.astimezone(NY).date().isoformat()==d and start.astimezone(NY).time().isoformat()!='00:00:00':
                        missing.append(name+'部分记录仅有日期，跨界未收录')
                        continue
                    label=d+'（美东日期）'
                else:
                    at=datetime.fromtimestamp(timestamp(d)/1000,CN)
                    if not start<at<=end:
                        continue
                    label=at.strftime('%m-%d %H:%M 北京')
                if name=='白宫':
                    try:
                        raw=get(u).decode()
                        b=' '.join(clean(z) for z in re.findall(r'<p\b[^>]*>(.*?)</p>',raw,re.S) if len(clean(z))>60)[:1300]
                    except Exception:
                        b=''
                seen.add(u)
                items.append(dict(source=name,title=clean(t)[:320],body=clean(b)[:1100],date=label,link=u))
        except Exception as e:
            print('::warning::US source unavailable',name,type(e).__name__)
            missing.append(name)
    if len(set(missing)&set(SITES))>len(SITES)-C['min_us']:
        raise RuntimeError('insufficient US coverage')
    return items,list(dict.fromkeys(missing))


def render(end,items,missing):
    lines=['# 美国两党每日简报','北京时间 '+end.strftime('%Y-%m-%d %H:%M')+" · 过去 "+str(C["us_hours"])+" 小时"]
    if missing:
        lines.append('核查不完整，未覆盖或时间待核对的来源为 '+'、'.join(missing)+'。')
    facts=[]
    if items:
        public=[dict(id=i,source=x['source'],title=x['title'],body=x['body'],date=x['date']) for i,x in enumerate(items)]
        out=ask(C['prompts']['us'],public)
        facts=[]
        used=set()
        for row in out['rows']:
            i=row['id']
            if type(i)!=int or not 0<=i<len(items) or i in used:
                raise ValueError('bad source')
            x=items[i]
            raw=x['title']+' '+x['body']
            if not evidence(row,raw) or not zh(row['fact'],200,raw):
                raise ValueError('unsupported fact')
            used.add(i)
            facts.append('- '+row['fact']+f" [{x['source']} · {x['date']}](<{x['link']}>)")
        if facts:
            for k in ('lead','risk'):
                if not zh(out[k],180,' '.join(r['fact'] for r in out['rows'])):
                    raise ValueError('unsupported synthesis')
            lines.extend([out['lead'],'\n'.join(facts),'**继续观察**　'+out['risk']])
    if not items or not facts:
        lines.append('已核实范围内无重大新增。')
    lines.append(' · '.join(f'[{n}]({u})' for n,u in SITES.items()))
    lines.append('规则版本 '+VERSION)
    return '\n\n'.join(lines)+'\n'


def run():
    end=datetime.now(CN)
    target=ROOT/'US-Daily.md'
    if target.exists() and ('规则版本 '+VERSION) in target.read_text() and end.date().isoformat() in target.read_text().splitlines()[2] and '核查不完整' not in target.read_text():
        return
    if end.hour<8:
        return
    items,missing=collect_us(end)
    if target.exists() and ('规则版本 '+VERSION) in target.read_text() and end.date().isoformat() in target.read_text().splitlines()[2]:
        if missing and any(n in target.read_text().split('。')[0] for n in missing) and not items:
            return
    report=render(end,items,missing)
    temp=target.with_suffix('.tmp')
    temp.write_text(report)
    temp.replace(target)
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as fp:
            fp.write(report)


if __name__=='__main__':
    run()
