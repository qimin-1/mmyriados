from playwright.sync_api import sync_playwright
from pathlib import Path
import sys
with sync_playwright() as pw:
 b=pw.chromium.launch(args=['--enable-unsafe-swiftshader','--ignore-gpu-blocklist'])
 pg=b.new_page(viewport={'width':int(sys.argv[1]) if len(sys.argv)>1 else 1440,'height':int(sys.argv[2]) if len(sys.argv)>2 else 900})
 pg.on('pageerror',lambda e:print(e))
 pg.on('console',lambda m:print(m.text[:1200]) if m.type in ['error','warning'] else None)
 pg.goto(Path('Town-Preview.html').resolve().as_uri())
 pg.set_default_timeout(24000)
 pg.wait_for_timeout(3500)
 if len(sys.argv)>3 and sys.argv[3]!='default':
  actions={'staff':'.citizen[title^=林屿]','more':'.districts button:nth-of-type(2)','scan':'.scanToggle','night':'.tools button:last-child','focus':'.mainSign','weather':'.weather','chat':'.ask'}
  pg.locator(actions[sys.argv[3]]).click()
  pg.wait_for_timeout(3500)
 pg.screenshot(path=sys.argv[4] if len(sys.argv)>4 else '../town.png')
 b.close()
