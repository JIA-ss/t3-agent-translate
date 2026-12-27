"""Cut the pixel headline font down to the characters the page uses.

Run it after changing a headline or a language name:
  pip install fonttools brotli
  python3 site/fonts.py <folder with fusion-pixel-12px-proportional-*.ttf>
Source: https://github.com/TakWolf/fusion-pixel-font (SIL OFL 1.1)
"""
import json, sys
from pathlib import Path
from fontTools import subset
from fontTools.ttLib import TTFont

here = Path(__file__).parent
out = here.parent / 'docs/assets/fonts'
styles = {'zh-CN': 'zh_hans', 'ja': 'ja', 'ko': 'ko'}
screens = '中' + ''.join(entry['screen'] for entry in json.loads((here / 'agent.json').read_text()).values())
wanted = {}
for file in sorted((here / 'locales').glob('*.json')):
    page = json.loads(file.read_text())
    text = page['hero']['line1'] + page['hero']['line2'] + ''.join(page['languages'].values())
    text += ''.join(page[part]['title'] for part in ('demo', 'phone', 'privacy', 'install', 'faq'))
    style = styles.get(file.stem, 'latin')
    wanted[style] = wanted.get(style, '') + text
# The two terminal screens look the same on every page.
wanted['screens'] = screens
for style, text in wanted.items():
    source = Path(sys.argv[1]) / f"fusion-pixel-12px-proportional-{'ko' if style == 'screens' else style}.ttf"
    font = TTFont(source)
    chars = set(text) - set('{}\n') | set(' ')
    missing = sorted(c for c in chars if ord(c) not in font.getBestCmap())
    if missing: sys.exit(f'{style}: no glyph for {missing}')
    options = subset.Options(flavor='woff2', layout_features=['*'])
    cut = subset.Subsetter(options)
    cut.populate(unicodes=[ord(c) for c in chars])
    cut.subset(font)
    target = out / f"pixel-{style.replace('_', '-')}.woff2"
    subset.save_font(font, str(target), options)
    print(target.name, len(chars), 'characters', target.stat().st_size, 'bytes')
