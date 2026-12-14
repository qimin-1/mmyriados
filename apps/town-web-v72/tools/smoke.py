"""Playwright checks, entirely local. Production traffic is intercepted by the browser test."""
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
import json,sys,re,datetime
from urllib.parse import urlparse
root=Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
 browser=pw.chromium.launch(args=['--enable-unsafe-swiftshader','--ignore-gpu-blocklist'])
 for mode in sys.argv[1:] or ['demo','mobile','legacy','v72']:
  pg=browser.new_page(viewport={'width':390 if mode=='mobile' else 1100,'height':845 if mode=='mobile' else 790})
  pg.set_default_timeout(28000)
  expect.set_options(timeout=26000)
  errors=[];calls=[]
  pg.add_init_script('''try{localStorage.setItem('yunqiBay:prefs',JSON.stringify({quality:'省电'}))}catch{}''')
  pg.on('pageerror',lambda e:errors.append(str(e)))
  pg.on('console',lambda m:errors.append(m.text[:200]) if m.type=='error' and 'status of' not in m.text else None)
  def outside():
   pg.mouse.click(8,113)
   expect(pg.locator('.selectBar,.panel,.wheel')).to_have_count(0)
  def exact(x):return pg.get_by_text(x,exact=True).first
  def click(x):exact(x).click()
  def title(x):pg.get_by_title(x,exact=True).first.click()
  def dialog(x):pg.get_by_role('dialog').get_by_text(x,exact=True).first.click()
  def read(route):
   req=route.request;path=urlparse(req.url).path
   if path=='/town-config.js':return route.fulfill(content_type='text/javascript',body='window.TOWN_CONFIG={mode:"'+mode+'",townName:"接口沙盒"}')
   if path.startswith('/api/'):
    path=re.sub('^/api(/v1)?','',path)
    calls.append((req.method,path,req.post_data,req.headers))
    world={'zones':[{'zone_id':'zone.citadel','display_name':'模拟总署','runtime_status':'ONLINE'}],'agents':[{'agent_id':'mayor','display_name':'模拟镇长','current_zone_id':'zone.citadel','lifecycle_state':'IDLE'}]}
    v={'items':[]}
    if path=='/bootstrap/status':v={'hasOwner':True}
    if path in ['/world/snapshot','/town/world']:v=world
    if path in ['/town/state','/health']:v={'emergencyStopped':False}
    if path in ['/ws-ticket','/auth/ws-ticket']:v={'ticket':''}
    if path=='/world/weather':v={'temperatureC':19,'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'weather':'rain','wind':.4}
    if path=='/tasks' and req.method=='POST':v={'taskId':'test-real'}
    if path=='/approvals':v={'items':[{'approvalId':'p1','title':'测试审批','state':'PENDING','actionHash':'h','version':4}]}
    if path=='/approvals/p1':v={'approvalId':'p1','title':'测试审批','state':'PENDING','actionHash':'h','version':4}
    if path=='/approvals/p1/decide':return route.fulfill(status=409,json={'error':{'message':'stale'}})
    return route.fulfill(json={'data':v} if mode=='v72' else v)
   f=root/'dist'/(path.lstrip('/') or 'index.html')
   if not f.is_file():return route.abort()
   return route.fulfill(path=str(f))
  print('check',mode,flush=True)
  if mode in ['legacy','v72']:
   pg.route('**/*',read)
   pg.goto('http://localhost:8127/')
   click('模拟总署')
   pg.locator('.selectBar .primary').click()
   pg.get_by_label('工作指令').fill('接口联调测试')
   click('确认派工')
   pg.wait_for_timeout(550)
   task=next(x for x in calls if x[0:2]==('POST','/tasks'))
   assert json.loads(task[2])['assignedAgentId' if mode=='legacy' else 'agentId']=='mayor'
   assert 'idempotency-key' in task[3]
   outside()
   title('待办 · 3');dialog('正式审批');dialog('测试审批');dialog('审批')
   pg.locator('form select').first.select_option('APPROVE')
   dialog('核对操作');dialog('确认提交')
   expect(pg.locator('.warn').last).to_contain_text('版本')
   post=next(x for x in calls if x[0:2]==('POST','/approvals/p1/decide'))
   assert json.loads(post[2])==({'decision':'APPROVED'} if mode=='legacy' else {'verdict':'APPROVE','expectedVersion':4,'actionHash':'h'})
   if mode=='legacy':expect(pg.locator('.weather')).to_contain_text('19°')
   else:assert post[3]['if-match']=='"4"'
  else:
   pg.goto((root/'Town-Preview.html').as_uri())
   expect(pg.locator('canvas')).to_be_visible()
   expect(pg.locator('.placard')).to_have_count(10)
   pg.locator('.scanToggle').click()
   expect(pg.locator('.codeTag:visible').first).to_be_visible()
   pg.locator('.scanToggle').click()
   pg.locator('.mainSign').click()
   pg.locator('.selectBar .primary').click()
   pg.get_by_label('工作指令').fill('整理联调记录')
   click('模拟派工')
   expect(pg.locator('.taskline')).to_contain_text('整理联调记录')
   pg.locator('.taskline').click()
   expect(pg.locator('h2').last).to_have_text('整理联调记录')
   outside()
   title('全镇急停');click('确认急停')
   title('恢复预览');click('获取恢复预览');click('确认放行')
   title('时间、气象与季节');dialog('雪');dialog('秋');outside()
   title('与镇长对话 · 空格')
   pg.locator('textarea').last.fill('演示一下')
   dialog('发送');expect(pg.locator('.bubble')).to_have_count(2)
   outside()
   title('工作 · 1');dialog('任务工单');dialog('整理联调记录')
   expect(pg.locator('.badge').first).to_have_text('待验收',timeout=18000)
   dialog('验收')
   pg.locator('form select').select_option('APPROVE')
   pg.locator('form textarea').first.fill('archives-1')
   dialog('核对操作');dialog('确认演练');dialog('完成')
   expect(pg.locator('.badge').first).to_have_text('已完成')
   outside()
   title('待办 · 3');dialog('正式审批');dialog('发布新一版整理规则');dialog('审批')
   pg.locator('form select').first.select_option('REJECT')
   dialog('核对操作');dialog('确认演练');dialog('完成')
   expect(pg.locator('.badge').first).to_have_text('已拒绝')
   outside()
   title('设置');dialog('全局配置');expect(pg.locator('details').first).to_be_visible()
   assert pg.locator('.panel').evaluate('(e)=>e.scrollWidth<=e.clientWidth+1')
   outside()
   pg.reload()
   title('工作 · 1');dialog('任务工单');dialog('整理联调记录')
   expect(pg.locator('.badge').first).to_have_text('已完成')
  assert not errors,errors
  print('PASS',mode,flush=True)
  pg.close()
 browser.close()

