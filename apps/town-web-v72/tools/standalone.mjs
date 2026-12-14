import { readFileSync as read, writeFileSync as write } from 'node:fs'
let s = read('dist/index.html', 'utf8'),
  code = ''
s = s
  .replace(/<script[^>]*src="\.\/assets\/([^"]+)"[^>]*><\/script>/, (_, n) => {
    code = read('dist/assets/' + n, 'utf8')
    return ''
  })
  .replace(
    /<link [^>]*href="\.\/assets\/([^"]+\.css)"[^>]*>/,
    (_, n) => '<style>' + read('dist/assets/' + n, 'utf8') + '</style>',
  )
  .replace(
    /<script src="\.\/town-config\.js"><\/script>/,
    '<script>window.TOWN_CONFIG={mode:"demo",townName:"云栖镇"}</script>',
  )
if (!code || s.includes('./assets/')) throw Error('standalone: missing assets')
write(
  'Town-Preview.html',
  s.replace(
    '</body>',
    () => '<script type="module">' + code.replace(/<\/script/gi, '<\\/script') + '</script></body>',
  ),
)
