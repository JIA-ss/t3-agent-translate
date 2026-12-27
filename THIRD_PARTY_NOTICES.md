# Upstream credits and licenses

This is an independent project. It does not bundle T3 Code or any vendor agent.

## omry/t3-agent-proxy

[Source at 9c328dc](https://github.com/omry/t3-agent-proxy/tree/9c328dca48d17b8d4f2f6901913de234f55aadda), version 0.1.16.
The child process lifecycle and JSON Lines framing in `src/process.mjs` and
`src/framing.mjs` are adapted from this project. Its instruction overrides,
MCP proxy, tool policies, and T3 guidance snapshots are not included.

MIT License

Copyright (c) 2026 Omry Yadan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Nigmat-future/codex-zh-bridge

[Source at 4351e8a](https://github.com/Nigmat-future/codex-zh-bridge/tree/4351e8a4dfed9d1fdacbe6c5ec99a2e6f25000df), version 0.1.0.
`src/protect.mjs` adapts the code and path protection approach with stricter
placeholder validation. No HTTP gateway or upstream credential routing is included.

MIT License

Copyright (c) 2026 Nigmat-future

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Homepage fonts

These files are used only by the project homepage in `docs/`. The wrappers do not use them.

- [Fusion Pixel Font](https://github.com/TakWolf/fusion-pixel-font) by TakWolf, with parts from Ark Pixel, Cubic 11 and Galmuri. `site/fonts.py` keeps only the characters the headlines need. SIL Open Font License 1.1 and the license texts in `docs/assets/fonts/LICENSE-fusion-pixel.txt`.
- [IBM Plex Sans and IBM Plex Mono](https://github.com/IBM/plex) by IBM Corp., unmodified files from the Fontsource packages. SIL Open Font License 1.1, see `docs/assets/fonts/LICENSE-ibm-plex.txt`.
