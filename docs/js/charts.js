/* NDMacroCharts - Core Chart Rendering Engine */

window.NewCoCharts = {
  data: null,
  mode: 'yoy',
  horizon: 24,
  chartElements: [],
  rendered: new Set(),

  async init(options) {
    this.mode = options.defaultMode || 'yoy';
    this.horizon = options.defaultHorizon || 24;
    this.totalSeriesIndex = options.totalSeriesIndex != null ? options.totalSeriesIndex : null;
    this.modes = options.modes || null;
    this.horizons = options.horizons || null;
    this.filters = options.filters || null;
    this.filterType = options.filterType || 'prefix';
    this.excludePatterns = options.excludePatterns || null;
    this.chartType = options.chartType || null; // 'bar' or 'line' to override default
    this.excludeFromTotalIndex = options.excludeFromTotalIndex != null ? options.excludeFromTotalIndex : null;
    this.categories = options.categories || null;
    this.activeCategory = null;
    this.categoryTotalIndex = null;
    this.cityFilters = options.cityFilters || null;
    this.activeCity = null;
    // Per-suffix total map for 'pct' mode when different series have different
    // denominators (e.g. JOLTS: _JOL series divided by Total Nonfarm _JOL,
    // _HIL series divided by Total Nonfarm _HIL, etc.). Resolved to indices
    // after data load.
    this.totalSeriesBySuffix = options.totalSeriesBySuffix || null;
    this.totalIndexBySuffix = null;

    // Show loading state
    const grid = document.getElementById('chart-grid');
    grid.innerHTML = '<div class="chart-loading" style="grid-column:1/-1">Loading data...</div>';

    // Fetch JSON data
    try {
      const resp = await fetch(options.dataUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      this.data = await resp.json();
    } catch (err) {
      grid.innerHTML = '<div class="chart-error" style="grid-column:1/-1">Failed to load data: ' + err.message + '</div>';
      return;
    }

    // Report-level download links: expose the stable URLs as plain
    // hyperlinks right under the page header. Derived from dataUrl.
    this.injectDownloadLinks(options.dataUrl);

    // Shift quarterly dates from start-of-quarter to end-of-quarter (e.g.
    // 2025-10-01 → 2025-12-01) so axis labels read as the closing month of
    // the quarter the value covers.
    if (options.dateAlignment === 'quarter-end') {
      const shift = (d) => {
        const m = d.match(/^(\d{4})-(\d{2})-01$/);
        if (!m) return d;
        const endMonth = parseInt(m[2], 10) + 2;
        return m[1] + '-' + String(endMonth).padStart(2, '0') + '-01';
      };
      this.data.series.forEach(s => {
        s.data.forEach(p => { p.date = shift(p.date); });
      });
    }

    // Generate computed series (e.g. subtract one series from another)
    if (options.computedSeries) {
      options.computedSeries.forEach(cs => {
        const a = this.data.series[cs.sources[0]];
        const b = this.data.series[cs.sources[1]];
        if (!a || !b) return;
        const bMap = {};
        b.data.forEach(d => { bMap[d.date] = d.value; });
        const data = a.data.map(d => ({
          date: d.date,
          value: (d.value != null && bMap[d.date] != null) ? d.value - bMap[d.date] : null
        }));
        this.data.series.push({ id: cs.id, name: cs.name, data: data });
      });
    }

    // Generate ratio series for every numerator/denominator suffix pair sharing a prefix.
    // E.g. { numeratorSuffix:'_NO', denominatorSuffix:'_VS', resultSuffix:'_BB' } pairs
    // 33C_NO with 33C_VS and emits 33C_BB = 33C_NO / 33C_VS at every shared date.
    if (options.computedRatios) {
      const idIndex = {};
      this.data.series.forEach((s, i) => { idIndex[s.id] = i; });
      options.computedRatios.forEach(cr => {
        this.data.series
          .filter(s => s.id.endsWith(cr.numeratorSuffix))
          .forEach(num => {
            const prefix = num.id.slice(0, -cr.numeratorSuffix.length);
            const denomIdx = idIndex[prefix + cr.denominatorSuffix];
            if (denomIdx == null) return;
            const denom = this.data.series[denomIdx];
            const denomMap = {};
            denom.data.forEach(d => { denomMap[d.date] = d.value; });
            const data = num.data.map(d => {
              const dv = denomMap[d.date];
              if (d.value == null || dv == null || dv === 0) {
                return { date: d.date, value: null };
              }
              return { date: d.date, value: d.value / dv };
            });
            const baseName = num.name.replace(/ - [^-]+$/, '');
            const resultName = baseName + ' - ' + (cr.resultNameSuffix || 'Ratio');
            this.data.series.push({
              id: prefix + cr.resultSuffix,
              name: resultName,
              data: data
            });
          });
      });
    }

    // Build series ID to array index map (for category total lookups)
    this.seriesIdMap = {};
    this.data.series.forEach((s, i) => { this.seriesIdMap[s.id] = i; });

    // Resolve totalSeriesBySuffix into a suffix -> index lookup for pct mode
    if (this.totalSeriesBySuffix) {
      this.totalIndexBySuffix = {};
      for (const [suffix, sid] of Object.entries(this.totalSeriesBySuffix)) {
        if (this.seriesIdMap[sid] != null) {
          this.totalIndexBySuffix[suffix] = this.seriesIdMap[sid];
        }
      }
    }

    // Update page title from data
    const pageTitle = document.querySelector('.page-header h1');
    if (pageTitle && this.data.metadata.title) {
      pageTitle.textContent = this.data.metadata.title;
    }

    // Initialize controls
    const controlsEl = document.getElementById('chart-controls');
    if (controlsEl) {
      const controlOpts = { mode: this.mode, horizon: this.horizon };
      if (this.modes) controlOpts.modes = this.modes;
      if (this.filters) controlOpts.filters = this.filters;
      if (this.categories) controlOpts.categories = this.categories;
      if (this.cityFilters) controlOpts.cityFilters = this.cityFilters;
      if (this.horizons) controlOpts.horizons = this.horizons;
      NewCoControls.init(controlsEl, controlOpts);
      this.mode = NewCoControls.mode;
      this.horizon = NewCoControls.horizon;
    }

    // Create chart cards
    grid.innerHTML = '';
    this.chartElements = [];

    this.data.series.forEach((series, i) => {
      // Skip permanently excluded series
      if (this.excludePatterns && this.excludePatterns.some(pat => series.id.includes(pat))) {
        this.chartElements.push(null);
        return;
      }

      const card = document.createElement('div');
      card.className = 'chart-card';
      card.dataset.seriesIndex = i;
      card.dataset.seriesId = series.id;
      card.innerHTML =
        '<div class="chart-title">' +
          '<span class="chart-title-text">' + this.escapeHtml(series.name) + '</span>' +
          '<button type="button" class="chart-csv-btn" data-fmt="csv" title="Download this series as CSV">CSV</button>' +
          '<button type="button" class="chart-csv-btn" data-fmt="xlsx" title="Download this series as Excel">XLSX</button>' +
        '</div>' +
        '<div class="chart-container" id="chart-' + i + '">' +
        '<div class="chart-loading">Loading...</div>' +
        '</div>';
      card.querySelectorAll('.chart-csv-btn').forEach(btn => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const fmt = btn.dataset.fmt;
          if (fmt === 'xlsx') this.downloadSeriesXLSX(series);
          else this.downloadSeriesCSV(series);
        });
      });
      grid.appendChild(card);
      this.chartElements.push(card);
    });

    // Initialize lazy loading
    NewCoLazyLoad.init((idx) => this.renderChart(idx));

    // Apply initial mode visibility
    this.applyModeVisibility();

    // Apply initial filter for pages with filter groups (e.g. Current/Future timing)
    if (NewCoControls.filterGroups) {
      this.activeFilter = NewCoControls.getGroupFilter();
    }
    // Apply visibility (populates grid with matching cards and starts observation)
    this.applyVisibility();

    // Listen for control changes
    document.addEventListener('modechange', (e) => {
      this.mode = e.detail;
      this.applyModeVisibility();
      this.reRenderVisible();
    });

    document.addEventListener('horizonchange', (e) => {
      this.horizon = e.detail;
      this.reRenderVisible();
    });

    document.addEventListener('filterchange', (e) => {
      this.activeFilter = e.detail;
      this.applyVisibility();
    });

    document.addEventListener('citychange', (e) => {
      this.activeCity = e.detail;
      this.applyVisibility();
    });

    document.addEventListener('categorychange', (e) => {
      this.applyCategory(e.detail);
    });
  },

  waitForPlotly() {
    if (typeof Plotly !== 'undefined') return Promise.resolve();
    return new Promise(resolve => {
      const check = setInterval(() => {
        if (typeof Plotly !== 'undefined') {
          clearInterval(check);
          resolve();
        }
      }, 50);
    });
  },

  async renderChart(index) {
    const card = this.chartElements[index];
    // Skip if card is not in the DOM (filtered out)
    if (!card || !card.isConnected) return;

    const series = this.data.series[index];
    if (!series) return;
    if (!series.data || series.data.length === 0) {
      const container = document.getElementById('chart-' + index);
      if (container) {
        container.innerHTML = '<div class="chart-no-data">No data &mdash; search timed out or returned an error</div>';
      }
      this.rendered.add(index);
      return;
    }

    await this.waitForPlotly();

    const containerId = 'chart-' + index;
    const container = document.getElementById(containerId);
    if (!container) return;

    const plotData = this.prepareData(series);

    // On phones: disable Plotly's drag/zoom so vertical swipes scroll the
    // page instead of being captured. Tooltips still work on tap.
    if (window.innerWidth <= 768) {
      plotData.layout.dragmode = false;
    }
    Plotly.newPlot(container, [plotData.trace], plotData.layout, {
      responsive: true,
      displayModeBar: false,
      scrollZoom: false,
      doubleClick: false
    });

    // Remove loading text if Plotly didn't replace it
    const loading = container.querySelector('.chart-loading');
    if (loading) loading.remove();

    this.rendered.add(index);
  },

  prepareData(series) {
    const rawDates = series.data.map(d => d.date);
    const rawValues = series.data.map(d => d.value);
    let dates, values, yLabel;

    if (this.mode === 'share' && this.categoryTotalIndex != null) {
      // Compute % share of category total
      const totalSeries = this.data.series[this.categoryTotalIndex];
      const totalMap = {};
      totalSeries.data.forEach(d => { totalMap[d.date] = d.value; });

      dates = [];
      values = [];
      for (let i = 0; i < rawDates.length; i++) {
        const totalVal = totalMap[rawDates[i]];
        dates.push(rawDates[i]);
        if (rawValues[i] == null || totalVal == null || totalVal === 0) {
          values.push(null);
        } else {
          values.push((rawValues[i] / totalVal) * 100);
        }
      }
      yLabel = '% Share';
    } else if (this.mode === 'pct') {
      // Resolve which total series to use: per-suffix map wins, then single index.
      let totalIdx = this.totalSeriesIndex;
      if (this.totalIndexBySuffix) {
        for (const [suffix, idx] of Object.entries(this.totalIndexBySuffix)) {
          if (series.id.endsWith(suffix)) { totalIdx = idx; break; }
        }
      }
      if (totalIdx == null) {
        // No total available for this series in pct mode
        dates = rawDates;
        values = rawValues.map(() => null);
        yLabel = '% of Total';
      } else {
        const totalSeries = this.data.series[totalIdx];
        const totalMap = {};
        totalSeries.data.forEach(d => { totalMap[d.date] = d.value; });

        dates = [];
        values = [];
        for (let i = 0; i < rawDates.length; i++) {
          const totalVal = totalMap[rawDates[i]];
          dates.push(rawDates[i]);
          if (rawValues[i] == null || totalVal == null || totalVal === 0) {
            values.push(null);
          } else {
            values.push((rawValues[i] / totalVal) * 100);
          }
        }
        yLabel = '% of Total';
      }
    } else if (this.mode === 'pct_ex' && this.totalSeriesIndex != null && this.excludeFromTotalIndex != null) {
      // Compute % of (total minus excluded series)
      const totalSeries = this.data.series[this.totalSeriesIndex];
      const excludeSeries = this.data.series[this.excludeFromTotalIndex];
      const totalMap = {};
      totalSeries.data.forEach(d => { totalMap[d.date] = d.value; });
      const excludeMap = {};
      excludeSeries.data.forEach(d => { excludeMap[d.date] = d.value; });

      dates = [];
      values = [];
      for (let i = 0; i < rawDates.length; i++) {
        const totalVal = totalMap[rawDates[i]];
        const excludeVal = excludeMap[rawDates[i]];
        dates.push(rawDates[i]);
        if (rawValues[i] == null || totalVal == null || excludeVal == null || (totalVal - excludeVal) === 0) {
          values.push(null);
        } else {
          values.push((rawValues[i] / (totalVal - excludeVal)) * 100);
        }
      }
      yLabel = '% of Total ex. Excluded';
    } else if (this.mode === 'spread' && this.totalSeriesIndex != null) {
      // Compute spread vs aggregate (series value minus total value)
      const totalSeries = this.data.series[this.totalSeriesIndex];
      const totalMap = {};
      totalSeries.data.forEach(d => { totalMap[d.date] = d.value; });

      dates = [];
      values = [];
      for (let i = 0; i < rawDates.length; i++) {
        const totalVal = totalMap[rawDates[i]];
        dates.push(rawDates[i]);
        if (rawValues[i] == null || totalVal == null) {
          values.push(null);
        } else {
          values.push(rawValues[i] - totalVal);
        }
      }
      yLabel = 'Spread vs Aggregate (pp)';
    } else if (this.mode === 'pop' || this.mode === 'pop3') {
      // Period-over-period change (current minus previous)
      const popDates = [];
      const popValues = [];
      for (let i = 1; i < rawDates.length; i++) {
        popDates.push(rawDates[i]);
        if (rawValues[i] == null || rawValues[i - 1] == null) {
          popValues.push(null);
        } else {
          popValues.push(rawValues[i] - rawValues[i - 1]);
        }
      }

      if (this.mode === 'pop3') {
        // Trailing 3-month sum of PoP changes
        dates = [];
        values = [];
        for (let i = 2; i < popDates.length; i++) {
          dates.push(popDates[i]);
          const v0 = popValues[i], v1 = popValues[i - 1], v2 = popValues[i - 2];
          if (v0 == null || v1 == null || v2 == null) {
            values.push(null);
          } else {
            values.push(v0 + v1 + v2);
          }
        }
        yLabel = 'Trailing 3-Month Change';
      } else {
        dates = popDates;
        values = popValues;
        yLabel = 'Period over Period Change';
      }
    } else if (this.mode === 'yoy3') {
      // 3-month rolling sum, then YoY % change
      const freq = this.data.metadata.frequency;
      const lookback = (freq === 'quarterly') ? 4 : (freq === 'weekly') ? 52 : 12;

      // Step 1: compute trailing 3-month sums
      const sum3Dates = [];
      const sum3Values = [];
      for (let i = 2; i < rawDates.length; i++) {
        sum3Dates.push(rawDates[i]);
        const v0 = rawValues[i], v1 = rawValues[i - 1], v2 = rawValues[i - 2];
        if (v0 == null || v1 == null || v2 == null) {
          sum3Values.push(null);
        } else {
          sum3Values.push(v0 + v1 + v2);
        }
      }

      // Step 2: YoY of the rolling sums
      dates = [];
      values = [];
      for (let i = lookback; i < sum3Dates.length; i++) {
        const current = sum3Values[i];
        const previous = sum3Values[i - lookback];
        dates.push(sum3Dates[i]);
        if (current == null || previous == null || previous === 0) {
          values.push(null);
        } else {
          values.push(((current - previous) / Math.abs(previous)) * 100);
        }
      }
      yLabel = '3-Mo Rolling Sum YoY %';
    } else if (this.mode === 'ttm') {
      // Trailing-window rolling sum, then YoY %. Window = one full year:
      // 4 quarters for quarterly data, 52 weeks for weekly, 12 months otherwise.
      const freq = this.data.metadata.frequency;
      const win = (freq === 'quarterly') ? 4 : (freq === 'weekly') ? 52 : 12;

      // Step 1: trailing sum of the last `win` values
      const rollDates = [];
      const rollValues = [];
      for (let i = win - 1; i < rawDates.length; i++) {
        rollDates.push(rawDates[i]);
        let sum = 0, ok = true;
        for (let j = 0; j < win; j++) {
          const v = rawValues[i - j];
          if (v == null) { ok = false; break; }
          sum += v;
        }
        rollValues.push(ok ? sum : null);
      }

      // Step 2: YoY (lag = same win)
      dates = [];
      values = [];
      for (let i = win; i < rollDates.length; i++) {
        const current = rollValues[i];
        const previous = rollValues[i - win];
        dates.push(rollDates[i]);
        if (current == null || previous == null || previous === 0) {
          values.push(null);
        } else {
          values.push(((current - previous) / Math.abs(previous)) * 100);
        }
      }
      yLabel = 'Trailing 12-Mo YoY %';
    } else if (this.mode === 'ttm_raw' || this.mode === 'ttm_pct') {
      // Trailing 12-month rolling sum — either as raw sum, or divided by the
      // matching total's trailing 12-month sum (composes TTM with % of Total).
      const freq = this.data.metadata.frequency;
      const win = (freq === 'quarterly') ? 4 : (freq === 'weekly') ? 52 : 12;

      // Helper: build a {date -> trailing-window sum} map for a series
      const rollingSum = (srs) => {
        const dts = srs.data.map(d => d.date);
        const vals = srs.data.map(d => d.value);
        const out = {};
        for (let i = win - 1; i < dts.length; i++) {
          let sum = 0, ok = true;
          for (let j = 0; j < win; j++) {
            const v = vals[i - j];
            if (v == null) { ok = false; break; }
            sum += v;
          }
          out[dts[i]] = ok ? sum : null;
        }
        return out;
      };

      const seriesTTM = rollingSum(series);

      if (this.mode === 'ttm_raw') {
        dates = [];
        values = [];
        for (const d of Object.keys(seriesTTM)) {
          if (seriesTTM[d] == null) continue;
          dates.push(d);
          values.push(seriesTTM[d]);
        }
        yLabel = 'Trailing 12-Mo Sum';
      } else {
        // Resolve which total series to use (same logic as pct mode)
        let totalIdx = this.totalSeriesIndex;
        if (this.totalIndexBySuffix) {
          for (const [suffix, idx] of Object.entries(this.totalIndexBySuffix)) {
            if (series.id.endsWith(suffix)) { totalIdx = idx; break; }
          }
        }
        if (totalIdx == null) {
          dates = Object.keys(seriesTTM);
          values = dates.map(() => null);
        } else {
          const totalTTM = rollingSum(this.data.series[totalIdx]);
          dates = [];
          values = [];
          for (const d of Object.keys(seriesTTM)) {
            const s = seriesTTM[d];
            const t = totalTTM[d];
            if (s == null || t == null || t === 0) continue;
            dates.push(d);
            values.push((s / t) * 100);
          }
        }
        yLabel = 'TTM % of Total';
      }
    } else if (this.mode === 'raw') {
      dates = rawDates;
      values = rawValues;
      yLabel = this.data.metadata.unit || 'Value';
    } else {
      // Compute YoY % change
      const freq = this.data.metadata.frequency;
      const lookback = (freq === 'quarterly') ? 4 : (freq === 'weekly') ? 52 : 12;
      dates = [];
      values = [];

      for (let i = lookback; i < rawDates.length; i++) {
        const current = rawValues[i];
        const previous = rawValues[i - lookback];
        dates.push(rawDates[i]);

        if (current == null || previous == null || previous === 0) {
          values.push(null);
        } else {
          values.push(((current - previous) / Math.abs(previous)) * 100);
        }
      }
      yLabel = 'YoY % Change';
    }

    // Apply time horizon filter
    if (this.horizon > 0 && dates.length > 0) {
      const lastDate = new Date(dates[dates.length - 1]);
      const cutoff = new Date(lastDate);
      cutoff.setMonth(cutoff.getMonth() - this.horizon);
      const cutoffStr = cutoff.toISOString().slice(0, 10);

      const startIdx = dates.findIndex(d => d >= cutoffStr);
      if (startIdx > 0) {
        dates = dates.slice(startIdx);
        values = values.slice(startIdx);
      }
    }

    // Color bars: positive = blue, negative = red-ish
    const colors = values.map(v =>
      v == null ? '#ccc' : (v >= 0 ? '#4a90d9' : '#e74c3c')
    );

    const isLine = this.chartType === 'bar' ? false :
      this.chartType === 'line' ? true :
      (this.mode === 'raw' || this.mode === 'pct' || this.mode === 'pct_ex' || this.mode === 'spread' || this.mode === 'share' || this.mode === 'ttm_raw' || this.mode === 'ttm_pct');

    return {
      trace: isLine ? {
        x: dates,
        y: values,
        type: 'scatter',
        mode: 'lines',
        line: { color: '#4a90d9', width: 2 },
        hovertemplate: '%{x|%b %Y}: %{y:.2f}<extra></extra>'
      } : {
        x: dates,
        y: values,
        type: 'bar',
        marker: { color: colors },
        hovertemplate: '%{x|%b %Y}: %{y:.2f}<extra></extra>'
      },
      layout: {
        margin: { t: 4, r: 8, b: 40, l: 50 },
        xaxis: {
          type: 'date',
          tickformat: '%b\n%Y',
          tickangle: 0,
          tickfont: { size: 9 },
          gridcolor: '#f0f0f0'
        },
        yaxis: {
          title: { text: yLabel, font: { size: 9 } },
          tickfont: { size: 9 },
          gridcolor: '#f0f0f0',
          zeroline: true,
          zerolinecolor: '#999',
          zerolinewidth: 1
        },
        height: 230,
        plot_bgcolor: '#fff',
        paper_bgcolor: '#fff',
        font: { family: 'Segoe UI, Roboto, sans-serif' }
      }
    };
  },

  applyModeVisibility() {
    // Hide denominator series in percentage modes
    if (this.totalSeriesIndex != null) {
      const totalCard = this.chartElements[this.totalSeriesIndex];
      if (totalCard) totalCard.style.display = (this.mode === 'pct' || this.mode === 'pct_ex') ? 'none' : '';
    }
    if (this.excludeFromTotalIndex != null) {
      const exCard = this.chartElements[this.excludeFromTotalIndex];
      if (exCard) exCard.style.display = (this.mode === 'pct_ex') ? 'none' : '';
    }
    // Hide per-suffix totals in any % of Total mode (each would render as 100% flat line)
    if (this.totalIndexBySuffix) {
      const totals = new Set(Object.values(this.totalIndexBySuffix));
      const isPctMode = (this.mode === 'pct' || this.mode === 'ttm_pct');
      totals.forEach(idx => {
        const card = this.chartElements[idx];
        if (card) card.style.display = isPctMode ? 'none' : '';
      });
    }
  },

  applyFilter(filterKey) {
    this.activeFilter = filterKey;
    this.applyVisibility();
  },

  applyVisibility() {
    const filterKey = this.activeFilter;
    const cityKey = this.activeCity;
    const grid = document.getElementById('chart-grid');

    // Remove all cards from the DOM (references kept in chartElements)
    while (grid.firstChild) {
      grid.removeChild(grid.firstChild);
    }

    // Re-append only matching cards
    this.chartElements.forEach(card => {
      if (!card) return;
      const sid = card.dataset.seriesId;

      // Check filter (component) match
      let filterMatch = true;
      if (filterKey) {
        if (this.filterType === 'suffix') {
          const suffixes = filterKey.split(',');
          filterMatch = sid && suffixes.some(s => sid.endsWith(s));
        } else {
          filterMatch = sid && sid.startsWith(filterKey);
        }
      }

      // Check city match (prefix-based)
      let cityMatch = true;
      if (cityKey) {
        cityMatch = sid && sid.startsWith(cityKey);
      }

      // Also respect mode visibility (e.g. hidden total series)
      if (filterMatch && cityMatch && card.style.display !== 'none') {
        grid.appendChild(card);
      }
    });

    // Queue unrendered visible cards for rendering
    NewCoLazyLoad.renderQueue = [];
    this.chartElements.forEach(el => {
      if (el && el.isConnected) {
        const idx = parseInt(el.dataset.seriesIndex, 10);
        if (!this.rendered.has(idx)) {
          NewCoLazyLoad.renderQueue.push(idx);
        }
        NewCoLazyLoad.observe(el);
      }
    });
    if (NewCoLazyLoad.renderQueue.length > 0 && !NewCoLazyLoad.rendering) {
      NewCoLazyLoad.processBatch();
    }

    requestAnimationFrame(() => {
      this.reRenderVisible();
    });
  },

  applyCategory(category) {
    this.activeCategory = category;
    const grid = document.getElementById('chart-grid');

    // Remove all cards from the DOM
    while (grid.firstChild) {
      grid.removeChild(grid.firstChild);
    }

    if (!category) {
      // Show all charts
      this.categoryTotalIndex = null;
      this.chartElements.forEach(card => { if (card) grid.appendChild(card); });
    } else {
      // Set the category total series for share calculations
      this.categoryTotalIndex = this.seriesIdMap[category.totalId] ?? null;

      // Parse ID range boundaries
      const startNum = parseInt(category.range[0].split('_').pop(), 10);
      const endNum = parseInt(category.range[1].split('_').pop(), 10);

      this.chartElements.forEach(card => {
        if (!card) return;
        const sid = card.dataset.seriesId;
        const num = parseInt(sid.split('_').pop(), 10);
        if (num >= startNum && num <= endNum) {
          grid.appendChild(card);
        }
      });
    }

    // Queue unrendered visible cards for rendering
    NewCoLazyLoad.renderQueue = [];
    this.chartElements.forEach(el => {
      if (el && el.isConnected) {
        const idx = parseInt(el.dataset.seriesIndex, 10);
        if (!this.rendered.has(idx)) {
          NewCoLazyLoad.renderQueue.push(idx);
        }
        NewCoLazyLoad.observe(el);
      }
    });
    if (NewCoLazyLoad.renderQueue.length > 0 && !NewCoLazyLoad.rendering) {
      NewCoLazyLoad.processBatch();
    }

    requestAnimationFrame(() => {
      this.reRenderVisible();
    });
  },

  reRenderVisible() {
    this.rendered.forEach(index => {
      const card = this.chartElements[index];
      if (!card || !card.isConnected) return;
      this.renderChart(index);
    });
  },

  escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  },

  injectDownloadLinks(dataUrl) {
    // Derive JSON / CSV / XLSX URLs from the dataUrl (e.g.
    // ../data/jolts/jolts.json -> ../data/jolts/jolts.csv and .xlsx).
    if (!dataUrl || !dataUrl.endsWith('.json')) return;
    const base = dataUrl.slice(0, -5);
    const jsonUrl = dataUrl;
    const csvUrl  = base + '.csv';
    const xlsxUrl = base + '.xlsx';
    // Find the page header and append a small download row if not already present.
    const header = document.querySelector('.page-header');
    if (!header || header.querySelector('.report-downloads')) return;
    const row = document.createElement('div');
    row.className = 'report-downloads';
    row.innerHTML =
      '<span class="report-downloads-label">Download full report:</span> ' +
      '<a href="' + csvUrl  + '" download>CSV</a> ' +
      '<span class="report-downloads-sep">&middot;</span> ' +
      '<a href="' + xlsxUrl + '" download>Excel</a> ' +
      '<span class="report-downloads-sep">&middot;</span> ' +
      '<a href="' + jsonUrl + '" download>JSON</a>';
    // Insert before the controls so it sits right under the <h1>/subtitle.
    const controls = header.querySelector('.controls');
    if (controls) header.insertBefore(row, controls);
    else header.appendChild(row);
  },

  downloadSeriesCSV(series) {
    const rows = ['date,value'];
    const esc = (v) => {
      const s = v == null ? '' : String(v);
      return /[,"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    (series.data || []).forEach(p => {
      if (p.value == null) return;
      rows.push(esc(p.date) + ',' + esc(p.value));
    });
    const safeId = (series.id || 'series').replace(/[^A-Za-z0-9_.-]/g, '_');
    const blob = new Blob(
      ['# series_id: ' + (series.id || '') + '\n# series_name: ' + (series.name || '') + '\n' + rows.join('\n') + '\n'],
      { type: 'text/csv;charset=utf-8' });
    this._triggerDownload(blob, safeId + '.csv');
  },

  async downloadSeriesXLSX(series) {
    await this._ensureSheetJS();
    const points = (series.data || []).filter(p => p.value != null);
    const rows = [['date', 'value']].concat(points.map(p => [p.date, p.value]));
    const ws = XLSX.utils.aoa_to_sheet(rows);
    // Title row above the data so Excel users see the series name at the top.
    XLSX.utils.sheet_add_aoa(ws, [[series.name || series.id], ['series_id: ' + (series.id || '')]], { origin: -1 });
    // Actually we need the title BEFORE the data — rebuild properly:
    const titled = [[series.name || series.id, ''], ['series_id: ' + (series.id || ''), ''], ['date', 'value']]
      .concat(points.map(p => [p.date, p.value]));
    const ws2 = XLSX.utils.aoa_to_sheet(titled);
    ws2['!cols'] = [{ wch: 14 }, { wch: 14 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws2, 'data');
    const safeId = (series.id || 'series').replace(/[^A-Za-z0-9_.-]/g, '_');
    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    this._triggerDownload(
      new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      safeId + '.xlsx');
  },

  _ensureSheetJS() {
    if (window.XLSX) return Promise.resolve();
    if (this._sheetJsPromise) return this._sheetJsPromise;
    this._sheetJsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Failed to load SheetJS'));
      document.head.appendChild(s);
    });
    return this._sheetJsPromise;
  },

  _triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
};
