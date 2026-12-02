# Weekly Stage Analysis

The public [Stage Analysis Screener definitions](https://www.stageanalysis.net/blog/1248342/stan-weinsteins-stages-now-available-in-stage-analysis-screener)
provide the 11 labels. Its [weeks-in-Stage description](https://www.stageanalysis.net/blog/1266025/video-five-new-filters-added-to-the-stage-analysis-screener-17-february-2025)
counts from the latest 2A or 4A. Global Stage Radar uses the following public
implementation details for the price tests.

- The 30-week SMA and its four-week percentage change define the trend. Above
  the SMA with a slope greater than +0.5% supplies upward evidence. Below it
  with a slope less than −0.5% supplies downward evidence. The remaining
  observations are Stage 1/3 once the price history is adequate.
- The engine keeps the last observed direction during Stage 1/3. A switch
  requires directional evidence and a close beyond the preceding 15 completed
  weeks' highest high or lowest low. That week is 2A or 4A. Without a break
  the old direction stays in memory. A resumption in that direction keeps the
  original start date if known.
- The 10-week SMA supplies the minus suffix for a close below it in Stage 2
  or above it in Stage 4. A reversal week has priority over the minus suffix.
  The confirmed reversal week counts as week 1 and 39 is the first B week.
  A trend already present at the start of usable history has unknown age.
  An omitted weekly bar resets price evidence and requires fresh warm-up.
- Existing asset freshness checks can withhold a Stage. Existing benchmark
  freshness, alignment and outperformance conditions govern candidates. A new
  entry requires 2A on the latest completed week and valid current and prior
  weeks for the alert. Relative-strength qualification changes are recorded
  independently and require two observed benchmark comparisons. Volume remains
  contextual.

The four-week slope, flat thresholds and prior-range tests were adapted from
[ARCStage at b5fe2402](https://github.com/himaghnamedhi/ARCStage/blob/b5fe2402c8549e02b1f8164a08313780ee9da0b8/ARCStage.pine).
ARCStage applies its prior-range test to the end of a contraction. Radar uses
the same prior range for transitions with an observed opposite trend. The
published Screener labels and these local price rules define the Radar results.

## ARCStage attribution

```text
MIT License

Copyright (c) 2026 Himaghna Medhi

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
