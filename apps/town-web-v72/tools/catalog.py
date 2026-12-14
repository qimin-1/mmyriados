import re,json
from pathlib import Path
p=Path('reference/AI_TOWN_OS_DEV_SPEC_V7_2.md')
if not p.exists():p=Path('../../outputs/AI_TOWN_OS_DEV_SPEC_V7_2.md')
s=p.read_text('utf8').splitlines()
a={}
for line in s[1849:1905]:
 if not line.startswith('| /'):continue
 k,description,actions=[x.strip() for x in line.strip('|').split('|')]
 path=k.split()[0][1:]
 if path=='agents/{agentId}/messages':continue
 path={'campaigns/{campaignId}/blackboard':'blackboard','zones/{zoneId}/releases':'releases'}.get(path,path)
 codes=k.split()[1] if ' ' in k else ''
 opts=[]
 for item in re.findall(r'(?:^|[、， ]|后者 |前者 )(\+?[a-z][a-z-]+)(?![a-zA-Z/])',actions):
    if item not in ('link','history'):opts.append(item)
 a[path]=dict(ops=codes,actions=opts,description=description,detail=actions)
a['war-rooms']={'ops':'LGC','actions':['contribute','resolve','abort'],'description':'议题与参会人','detail':'圆桌会议'}
a['horizons']['actions']=['roll']
a['candidates']={'ops':'LG','actions':['decide'],'description':'待评估','detail':'评估候选'}
a['sessions']={'ops':'LG','actions':['revoke'],'description':'登录会话','detail':'可单独撤销'}
params={}
for line in s[2121:2177]:
 if not line.startswith('| '): continue
 k,kv,desc=[x.strip() for x in line.strip('|').split('|')]
 for val in kv.split('，'):
    if '=' in val:
     prop,v=val.split('=',1);params[k+'.'+prop]=[v,desc]
for name,data in [('catalog',a),('params',params)]:
 Path('src/'+name+'.json').write_text(json.dumps(data,ensure_ascii=False,indent=1),'utf8')
for n,i in a.items():print(n,i['ops'],','.join(i['actions']))
print(len(params))
