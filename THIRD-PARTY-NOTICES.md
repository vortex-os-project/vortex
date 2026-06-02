# Third-Party Notices

VortEX (`@vortex-os/base`) includes third-party material. The full license text
for each is reproduced below, as required by its terms.

---

## gencrewai/aiops — Claude Code statusLine

The VortEX statusLine script shipped at `templates/statusline/vortex-statusline.sh`
(installed by `vortex init` / `vortex statusline` to `.claude/vortex-statusline.sh`)
is **adapted** from the `claude-statusline.sh` script in
[gencrewai/aiops](https://github.com/gencrewai/aiops).

Modifications by VortEX: the mirrored context-percentage and 5h-remaining lines
were removed, a 7-day reset countdown was added, and a VortEX instance segment
(`🌀 VortEX │ mem N · log N · dec N │ last: …`, shown only when the working
folder is a VortEX instance) was added. The model/context/cost, project/git, and
rate-limit bar is otherwise the upstream design.

Upstream is licensed under the MIT License:

```
MIT License

Copyright (c) 2026 Jung-Wan Kim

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
```
