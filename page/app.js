(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const bridge = globalThis.magpie || {};
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const state = {
    data: null,
    tab: "board",
    account: "all",
    range: 7,
    usageRange: 7,
    metric: "consumed",
    live: false,
    loading: true,
    refreshing: false,
    polling: false,
    recentLimit: 20,
    lastAutoRefresh: 0,
    reloading: false,
  };

  const nf = new Intl.NumberFormat("zh-CN");
  const nf1 = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
  const nf2 = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
  const compact = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
  const timeFmt = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit",
  });
  const timeSecFmt = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });

  boot();

  async function boot() {
    setupTabs();
    setupControls();
    setupRefresh();
    setupBridge();
    await readyTheme();
    await loadInitial();
    paint();
    if (state.data) await connectLive();
    schedulePoll();
    if (state.data) maybeAutoRefresh();
  }

  function readyTheme() {
    const ready = bridge.ready
      ? Promise.race([Promise.resolve(bridge.ready), new Promise(resolve => setTimeout(() => resolve({}), 1200))])
      : Promise.resolve({});
    return ready.catch(() => ({}));
  }

  function setupBridge() {
    const update = theme => {
      if (!theme) return;
      if (theme.dark != null) document.documentElement.dataset.lxTheme = theme.dark ? "dark" : "light";
      if (theme.lang) document.documentElement.lang = theme.lang;
    };
    const theme = bridge.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? { dark: true, lang: "zh" } : { dark: false, lang: "zh" });
    update(theme);
    if (bridge.onTheme) bridge.onTheme(update);
    if (bridge.onVisibility) bridge.onVisibility(visible => { if (visible) pollOnce(); });
    if (!bridge.theme) {
      document.documentElement.dataset.lxTheme = theme.dark ? "dark" : "light";
    }
  }

  function loadInitial() {
    return loadScript().then(next => applyData(next)).catch(() => {
      state.loading = false;
      state.error = "missing";
      setNotice("还没有生成灵犀用量数据，正在等待插件写出第一份快照…");
    });
  }

  function loadScript() {
    return new Promise((resolve, reject) => {
      document.querySelectorAll("script[data-lx-data]").forEach(script => script.remove());
      const script = document.createElement("script");
      script.src = `data.js?t=${Date.now()}`;
      script.dataset.lxData = "1";
      script.onload = () => {
        const next = globalThis.WPSLINGXI_STATS;
        script.remove();
        if (next && typeof next === "object") resolve(next);
        else reject(new Error("empty snapshot"));
      };
      script.onerror = () => {
        script.remove();
        reject(new Error("data.js unavailable"));
      };
      document.head.append(script);
    });
  }

  function applyData(next) {
    if (!next || typeof next !== "object") return;
    if (state.data) {
      next.service ||= state.data.service;
      next.build ||= state.data.build;
    }
    state.data = next;
    state.loading = false;
    state.error = "";
    setNotice("");
    const version = $("version");
    if (next.version) {
      version.hidden = false;
      version.textContent = `v${next.version}`;
    }
    if (state.account !== "all" && !next.accounts?.some(account => account.key === state.account)) {
      state.account = "all";
    }
    const currentBuild = new URL(location.href).searchParams.get("wb-build");
    if (next.build && currentBuild && next.build !== currentBuild && !state.reloading) {
      state.reloading = true;
      const url = new URL(location.href);
      url.searchParams.set("wb-build", next.build);
      try { location.replace(url.href); } catch {
        state.reloading = false;
      }
      return;
    }
    paint();
  }

  async function connectLive() {
    const service = state.data?.service;
    if (!service?.url || !service?.token) {
      state.live = false;
      setLive("cached");
      return;
    }
    const bases = [];
    if (bridge.service) bases.push(bridge.service);
    bases.push(service.url);
    for (const base of bases) {
      try {
        const response = await fetch(joinUrl(base, "/api/snapshot"), {
          headers: { "X-Lingxi-Panel": service.token },
          cache: "no-store",
        });
        if (response.status === 401 || response.status === 403) {
          try { applyData(await loadScript()); } catch {}
          continue;
        }
        if (!response.ok) continue;
        const next = await response.json();
        if (next?.generated) {
          state.live = true;
          applyData(next);
          setLive("live");
          return;
        }
      } catch {}
    }
    state.live = false;
    setLive("cached");
  }

  function joinUrl(base, path) {
    if (!base) return path;
    return `${String(base).replace(/\/+$/, "")}${path}`;
  }

  function schedulePoll(delay) {
    clearTimeout(schedulePoll.timer);
    const wait = delay ?? (state.refreshing ? 2000 : 15_000);
    schedulePoll.timer = setTimeout(async () => {
      if (!state.polling && !document.hidden && bridge.visible !== false) {
        await pollOnce();
      }
      schedulePoll();
    }, wait);
  }

  async function pollOnce() {
    if (state.polling) return;
    state.polling = true;
    try {
      if (state.live) {
        await connectLive();
      } else {
        try { applyData(await loadScript()); } catch {
          state.error = "missing";
          setNotice("还没有生成灵犀用量数据，正在等待插件写出第一份快照…");
        }
      }
    } finally {
      state.polling = false;
    }
  }

  function maybeAutoRefresh() {
    const data = state.data;
    if (!data) return;
    const quotaAt = Date.parse(data.totals?.lastQuotaAt || data.generated || "");
    const requestAt = Date.parse(data.totals?.lastRequestAt || "");
    const now = Date.now();
    const stale = !Number.isFinite(quotaAt) || now - quotaAt > 90_000;
    const active = Number.isFinite(requestAt) && now - requestAt < 20_000;
    if (!stale || active) return;
    if (now - state.lastAutoRefresh < 180_000) return;
    state.lastAutoRefresh = now;
    setTimeout(() => { if (!state.refreshing) refresh(false); }, 1200);
  }

  function setupRefresh() {
    $("refresh").addEventListener("click", () => refresh(true));
  }

  async function refresh(manual) {
    if (state.refreshing) return;
    if (!state.data) return;
    state.refreshing = true;
    const button = $("refresh");
    button.disabled = true;
    button.classList.add("is-busy");
    setLive("loading");
    const service = state.data.service;
    try {
      if (service?.token) {
        const bases = [];
        if (bridge.service) bases.push(bridge.service);
        bases.push(service.url);
        for (const base of bases) {
          try {
            const response = await fetch(joinUrl(base, "/api/refresh"), {
              method: "POST",
              headers: { "X-Lingxi-Panel": service.token },
              cache: "no-store",
            });
            if (response.status === 429) {
              setNotice("刚刚刷新过余额，请稍后再试。", "warn");
              return;
            }
            if (!response.ok) continue;
            const result = await response.json();
            if (result?.snapshot) applyData(result.snapshot);
            if (result?.ok) setNotice(`余额已刷新 · ${timeOf(new Date().toISOString())}`);
            else if (result?.errors?.length) setNotice(`部分账号刷新失败：${result.errors.map(error => error.error || "失败").join("；")}`, "warn");
            else setNotice("余额已刷新。");
            setLive("live");
            return;
          } catch {}
        }
      }
      const wrote = await requestViaOptions();
      if (wrote) {
        setNotice("已请求刷新，等待插件处理…");
        setLive("loading");
        setTimeout(() => { if (!state.refreshing) schedulePoll(2000); }, 2000);
      } else {
        setNotice("刷新失败：当前页面无法连接插件服务。", "error");
        setLive("error");
      }
    } finally {
      state.refreshing = false;
      button.disabled = false;
      button.classList.remove("is-busy");
      if (!state.live) setLive("cached");
      if (!manual) schedulePoll();
    }
  }

  async function requestViaOptions() {
    if (!bridge.options?.set) return false;
    try {
      const current = (await bridge.options.get?.()) || {};
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await bridge.options.set({
        ...current,
        panelRefresh: { id, at: new Date().toISOString() },
      });
      return true;
    } catch {
      return false;
    }
  }

  function setupTabs() {
    const tabs = [...document.querySelectorAll(".lx-tabs [role=tab]")];
    const activate = name => {
      state.tab = name;
      for (const tab of tabs) {
        const selected = tab.dataset.tab === name;
        tab.setAttribute("aria-selected", selected ? "true" : "false");
        tab.tabIndex = selected ? 0 : -1;
        const panel = $(`panel-${tab.dataset.tab}`);
        if (panel) panel.hidden = !selected;
      }
      try { history.replaceState(null, "", `#${name}`); } catch {}
    };
    for (const tab of tabs) {
      tab.addEventListener("click", () => activate(tab.dataset.tab));
      tab.addEventListener("keydown", event => {
        const index = tabs.indexOf(tab);
        let next = -1;
        if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
        else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = tabs.length - 1;
        if (next >= 0) {
          event.preventDefault();
          tabs[next].focus();
          activate(tabs[next].dataset.tab);
        }
      });
    }
    const initial = (location.hash || "").replace(/^#/, "");
    activate(["board", "usage", "accounts"].includes(initial) ? initial : "board");
  }

  function setupControls() {
    $("board-range").addEventListener("click", event => {
      const button = event.target.closest("button[data-range]");
      if (!button) return;
      state.range = Number(button.dataset.range) || 7;
      for (const item of $("board-range").querySelectorAll("button")) {
        item.setAttribute("aria-pressed", item === button ? "true" : "false");
      }
      paint();
    });
    $("usage-range").addEventListener("click", event => {
      const button = event.target.closest("button[data-range]");
      if (!button) return;
      state.usageRange = Number(button.dataset.range) || 7;
      for (const item of $("usage-range").querySelectorAll("button")) {
        item.setAttribute("aria-pressed", item === button ? "true" : "false");
      }
      paint();
    });
    $("usage-metric").addEventListener("click", event => {
      const button = event.target.closest("button[data-metric]");
      if (!button) return;
      state.metric = button.dataset.metric;
      for (const item of $("usage-metric").querySelectorAll("button")) {
        item.setAttribute("aria-pressed", item === button ? "true" : "false");
      }
      paint();
    });
  }

  function paint() {
    const data = state.data;
    if (!data) {
      renderEmpty();
      return;
    }
    state.loading = false;
    renderChips();
    renderKpis();
    renderTrend();
    renderAccounts();
    renderUsage();
    renderDetails();
    renderNotes();
    setLive(state.live ? "live" : "cached");
  }

  function renderChips() {
    const accounts = state.data.accounts || [];
    for (const id of ["account-chips", "usage-account-chips"]) {
      const container = $(id);
      container.replaceChildren();
      container.append(chip("全部", "all", accounts.length));
      for (const account of accounts) {
        container.append(chip(account.name, account.key, account.today?.requests || 0));
      }
    }
  }

  function chip(label, key, count) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lx-chip";
    button.setAttribute("aria-pressed", state.account === key ? "true" : "false");
    button.dataset.account = key;
    const dot = document.createElement("i");
    dot.className = "lx-chip-dot";
    dot.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = label;
    button.append(dot, text);
    if (count) {
      const small = document.createElement("small");
      small.className = "muted";
      small.textContent = formatNumber(count);
      button.append(small);
    }
    button.addEventListener("click", () => {
      state.account = state.account === key ? "all" : key;
      paint();
    });
    return button;
  }

  function selectedAccounts() {
    const accounts = state.data?.accounts || [];
    if (state.account === "all") return accounts;
    return accounts.filter(account => account.key === state.account);
  }

  function selectedAccount() {
    return state.account === "all" ? null : selectedAccounts()[0] || null;
  }

  function visibleDays(range) {
    const days = (state.data?.days || []).slice(-range);
    if (state.account === "all") return days;
    return days.map(day => {
      const account = day.accounts?.[state.account] || {};
      return {
        ...day,
        requests: account.requests || 0,
        in: account.in || 0,
        out: account.out || 0,
        cacheRead: account.cacheRead || 0,
        tokens: account.tokens || 0,
        ms: account.ms || 0,
        ttftMs: account.ttftMs || 0,
        ttftCount: account.ttftCount || 0,
        consumed: account.consumed,
        gained: account.gained,
      };
    });
  }

  function renderKpis() {
    const data = state.data;
    const account = selectedAccount();
    const today = account ? account.today : null;
    const totals = data.totals || {};
    const consumed = account ? today?.consumed : totals.consumedToday;
    const requests = account ? today?.requests : totals.requestsToday;
    const gained = account ? today?.gained : totals.gainedToday;
    const balance = account ? account.balance : totals.balance;
    const known = account ? (account.balance == null ? 0 : 1) : totals.knownBalances;
    const observed = account ? today?.observedFrom : totals.observedFrom;
    const complete = account ? today?.consumedComplete : totals.consumedTodayComplete;
    const checkin = account ? account.checkin : firstCheckin();
    const accounts = selectedAccounts();
    const multiple = !account && accounts.length > 1;
    const checkinSub = checkin?.streak
      ? (multiple
          ? `${accounts.length} 个账号 · 签到 +${formatNumber(checkin.credit || 0)} 智点/账号`
          : `签到 +${formatNumber(checkin.credit || 0)} 智点 · 连签 ${checkin.streak} 天`)
      : checkin?.credit
        ? `签到 +${formatNumber(checkin.credit)} 智点`
        : "暂无签到记录";
    const container = $("kpis");
    container.replaceChildren(
      kpi("今日消耗", consumed == null ? "—" : formatCredits(consumed), consumed == null
        ? `${formatNumber(requests || 0)} 次请求 · 正在建立基线`
        : `${formatNumber(requests || 0)} 次请求${complete ? "" : ` · 统计起点 ${timeOf(observed)}`}`,
      consumed == null ? "is-empty" : "", consumed == null ? "" : "智点"),
      kpi("今日获得", gained == null ? "—" : `+${formatCredits(gained)}`, checkinSub,
      gained > 0 ? "is-pos" : gained == null ? "is-empty" : "", gained == null ? "" : "智点"),
      kpi("当前余额", balance == null ? "—" : formatNumber(balance), `${known || 0} 个账号 · ${timeOf(totals.lastQuotaAt) === "—" ? "等待刷新" : `${timeOf(totals.lastQuotaAt)} 更新`}`, balance == null ? "is-empty" : "", balance == null ? "" : "智点"),
    );
  }

  function firstCheckin() {
    return (state.data?.accounts || []).find(account => account.checkin?.streak || account.checkin?.credit)?.checkin || null;
  }

  function kpi(label, value, sub, className = "", unit = "") {
    const cell = document.createElement("div");
    cell.className = "lx-kpi";
    const title = document.createElement("span");
    title.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    if (className) strong.className = className;
    if (unit) {
      const unitEl = document.createElement("span");
      unitEl.className = "lx-unit";
      unitEl.textContent = unit;
      strong.append(unitEl);
    }
    const small = document.createElement("small");
    small.textContent = sub;
    cell.append(title, strong, small);
    return cell;
  }

  function renderTrend() {
    const days = visibleDays(state.range);
    $("trend-title").textContent = `近 ${state.range} 天消耗`;
    renderChart($("trend-chart"), days, {
      value: day => day.consumed,
      gain: day => day.gained,
      label: "消耗",
      unit: "智点",
      format: formatCredits,
      empty: "智点消耗从本版本安装后开始记录；请求与获得已有数据。",
    });
  }

  function renderChart(container, days, options) {
    container.replaceChildren();
    if (!days.length) {
      container.append(emptyState("还没有数据", "先在 Magpie 里使用一次 WPS 灵犀。"));
      return;
    }
    const values = days.map(day => Number(options.value(day)) || 0);
    const max = Math.max(1, ...values);
    const height = 150;
    const width = 720;
    const slot = width / days.length;
    const barWidth = Math.max(4, Math.min(30, slot * 0.58));
    const bars = document.createElement("div");
    bars.className = "lx-chart-bars";
    const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height + 8}`, role: "img", "aria-label": options.label });
    for (const ratio of [0, 0.5, 1]) {
      const y = 4 + (height - 8) * ratio;
      svg.append(svgEl("line", { x1: 0, x2: width, y1: y, y2: y, class: "lx-chart-grid" }));
    }
    let hasValue = false;
    days.forEach((day, index) => {
      const raw = options.value(day);
      const value = Number(raw) || 0;
      if (Number.isFinite(raw) && raw > 0) hasValue = true;
      const barHeight = value > 0 ? Math.max(2, (value / max) * (height - 12)) : 0;
      const x = index * slot + (slot - barWidth) / 2;
      const y = height - barHeight;
      const group = svgEl("g", {
        class: "lx-chart-point",
        tabindex: "0",
        role: "img",
        "aria-label": `${day.label}：${options.label} ${value ? options.format(value) : "未记录"}${options.unit ? ` ${options.unit}` : ""}${options.gain && day.gained ? `，获得 ${formatCredits(day.gained)} 智点` : ""}${day.day === state.data.today ? "，今日" : ""}`,
      });
      const rect = svgEl("rect", {
        x, y, width: barWidth, height: Math.max(0, barHeight), rx: Math.min(4, barWidth / 2),
        class: `lx-chart-bar${day.day === state.data.today ? " is-today" : ""}${raw == null ? " is-muted" : ""}`,
      });
      group.append(rect);
      if (options.gain && day.gained > 0) {
        group.append(svgEl("circle", {
          cx: x + barWidth / 2, cy: 8, r: 2.6, class: "lx-chart-gain",
        }));
      }
      const title = svgEl("title");
      title.textContent = `${day.label} · ${options.label} ${options.format(raw)}${options.gain && day.gained ? ` · 获得 ${formatCredits(day.gained)}` : ""}`;
      group.append(title);
      group.addEventListener("pointerenter", () => showTip(group, day, options));
      group.addEventListener("focus", () => showTip(group, day, options));
      group.addEventListener("pointerleave", hideTip);
      group.addEventListener("blur", hideTip);
      svg.append(group);
    });
    if (!hasValue) {
      container.append(emptyState("还没有可画的消耗", options.empty));
      return;
    }
    bars.append(svg);
    const labels = document.createElement("div");
    labels.className = "lx-chart-labels";
    labels.style.setProperty("--lx-days", String(days.length));
    const step = days.length > 14 ? 3 : 1;
    days.forEach((day, index) => {
      const span = document.createElement("span");
      span.textContent = index % step === 0 || index === days.length - 1 ? day.label : "";
      if (day.day === state.data.today) span.className = "is-today";
      labels.append(span);
    });
    container.append(bars, labels);
  }

  function showTip(target, day, options) {
    const tip = $("tip");
    const rect = target.getBoundingClientRect();
    const parts = [`${day.label}`, `${options.label} ${options.format(options.value(day))}${options.unit ? ` ${options.unit}` : ""}`];
    if (day.requests) parts.push(`${formatNumber(day.requests)} 次请求`);
    if (options.gain && day.gained) parts.push(`获得 ${formatCredits(day.gained)}`);
    tip.textContent = parts.join(" · ");
    tip.hidden = false;
    tip.style.left = `${rect.left + rect.width / 2}px`;
    tip.style.top = `${rect.top}px`;
  }

  function hideTip() {
    $("tip").hidden = true;
  }

  function renderAccounts() {
    const container = $("account-cards");
    container.replaceChildren();
    const accounts = selectedAccounts();
    if (!accounts.length) {
      container.append(emptyState("还没有灵犀账号", "先在 Magpie 里登录 WPS 灵犀。"));
      return;
    }
    for (const account of accounts) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "lx-account";
      card.setAttribute("aria-pressed", state.account === account.key ? "true" : "false");
      card.addEventListener("click", () => {
        state.account = state.account === account.key ? "all" : account.key;
        paint();
      });
      card.append(accountCard(account, false));
      container.append(card);
    }
  }

  function accountCard(account, detail) {
    const fragment = document.createDocumentFragment();
    const head = document.createElement("div");
    head.className = "lx-account-head";
    const avatar = document.createElement("span");
    avatar.className = "lx-avatar";
    avatar.dataset.tone = String(avatarTone(account.key));
    avatar.textContent = avatarLetter(account.name);
    const name = document.createElement("div");
    name.className = "lx-account-name";
    const strong = document.createElement("strong");
    strong.textContent = account.name || "灵犀账号";
    const small = document.createElement("small");
    const suffix = account.nameSuffix && !String(account.name || "").includes(account.nameSuffix)
      ? `···${account.nameSuffix} · `
      : "";
    small.textContent = `${suffix}${relative(account.lastAt)}`;
    name.append(strong, small);
    head.append(avatar, name);
    if (account.checkin?.streak) {
      const streak = document.createElement("span");
      streak.className = "lx-streak";
      streak.textContent = `连签 ${account.checkin.streak} 天`;
      head.append(streak);
    }
    fragment.append(head);

    const balance = document.createElement("div");
    balance.className = "lx-account-balance";
    const amount = document.createElement("strong");
    amount.textContent = account.balance == null ? "—" : formatNumber(account.balance);
    const total = document.createElement("span");
    total.textContent = account.total == null ? "智点" : `\u00A0/ ${formatNumber(account.total)} 智点`;
    balance.append(amount, total);
    fragment.append(balance);

    if (account.balance != null && account.total > 0) {
      const expiring = (account.expiring || []).reduce((sum, item) => sum + (Number(item.balance) || 0), 0);
      const remainingPct = Math.max(0, Math.min(1, account.balance / account.total));
      const expiringPct = Math.min(remainingPct, Math.max(0, expiring / account.total));
      const bar = document.createElement("div");
      bar.className = "lx-bar";
      bar.setAttribute("role", "img");
      bar.setAttribute("aria-label", `剩余 ${Math.round(remainingPct * 100)}%，临时积分 ${Math.round(expiringPct * 100)}%`);
      const main = document.createElement("i");
      main.className = "lx-bar-main";
      main.style.width = `${Math.max(0, remainingPct - expiringPct) * 100}%`;
      const warn = document.createElement("i");
      warn.className = "lx-bar-expiring";
      warn.style.width = `${expiringPct * 100}%`;
      bar.append(main, warn);
      fragment.append(bar);
    }

    const meta = document.createElement("div");
    meta.className = "lx-account-meta";
    const remaining = document.createElement("span");
    remaining.textContent = account.total
      ? `剩余 ${account.balance == null ? "—" : Math.round((account.balance / account.total) * 100)}%`
      : "钱包型账号";
    const used = document.createElement("span");
    used.textContent = `已用 ${formatCredits(account.consumedLifetime)} 智点`;
    meta.append(remaining, used);
    fragment.append(meta);

    if (account.expiring?.length) {
      const expiring = document.createElement("div");
      expiring.className = "lx-expiring";
      for (const item of account.expiring.slice(0, detail ? 30 : 3)) {
        const chip = document.createElement("span");
        chip.textContent = `${formatNumber(item.balance)} · ${item.label} 到期`;
        expiring.append(chip);
      }
      if (!detail && account.expiring.length > 3) {
        const more = document.createElement("span");
        more.textContent = `+${account.expiring.length - 3}`;
        expiring.append(more);
      }
      fragment.append(expiring);
    }

    const stats = document.createElement("div");
    stats.className = "lx-account-stats";
    stats.append(
      stat("今日消耗", account.today?.consumed == null ? "—" : formatCredits(account.today.consumed), "智点"),
      stat("今日请求", formatNumber(account.today?.requests || 0)),
      stat("7 天消耗", account.week?.consumed == null ? "—" : formatCredits(account.week.consumed), "智点"),
      stat("7 天请求", formatNumber(account.week?.requests || 0)),
      ...(detail ? [
        stat("今日获得", `+${formatCredits(account.today?.gained || 0)}`, "智点"),
        stat("连签", account.checkin?.streak ? `${account.checkin.streak} 天` : "—"),
      ] : []),
    );
    fragment.append(stats);

    const spark = sparkline(account.balanceHistory);
    if (spark) {
      const wrap = document.createElement("div");
      wrap.className = "lx-spark";
      wrap.setAttribute("role", "img");
      wrap.setAttribute("aria-label", "近 7 天余额走势");
      wrap.append(spark);
      fragment.append(wrap);
    }

    if (detail) {
      const section = document.createElement("div");
      section.className = "lx-detail-section";
      const title = document.createElement("h3");
      title.textContent = "常用模型";
      section.append(title);
      const list = document.createElement("div");
      list.className = "lx-detail-list";
      for (const model of account.models || []) {
        const item = document.createElement("span");
        item.textContent = `${model.name} · ${formatNumber(model.requests)}`;
        list.append(item);
      }
      if (!account.models?.length) {
        const item = document.createElement("span");
        item.textContent = "暂无请求";
        list.append(item);
      }
      section.append(list);
      fragment.append(section);
    }

    const foot = document.createElement("div");
    foot.className = "lx-account-foot";
    const models = account.models?.[0];
    foot.append(
      spanText(models ? `主力 ${models.name}` : "暂无模型记录"),
      spanText(`30 天 ${formatNumber(account.requests30d || 0)} 次`),
    );
    fragment.append(foot);
    return fragment;
  }

  function stat(label, value, unit = "") {
    const box = document.createElement("div");
    const span = document.createElement("span");
    span.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    if (unit && value !== "—") {
      const unitEl = document.createElement("span");
      unitEl.className = "lx-unit";
      unitEl.textContent = unit;
      strong.append(unitEl);
    }
    box.append(span, strong);
    return box;
  }

  function renderUsage() {
    const days = visibleDays(state.usageRange);
    const requests = sum(days, "requests");
    const input = sum(days, "in");
    const output = sum(days, "out");
    const cache = sum(days, "cacheRead");
    const totalInput = input + cache;
    const cacheHit = totalInput > 0 ? cache / totalInput : null;
    const credits = sum(days, "consumed");
    const creditsKnown = days.some(day => day.consumed != null);
    const container = $("usage-kpis");
    container.replaceChildren(
      kpi("区间消耗", creditsKnown ? formatCredits(credits) : "—", `近 ${state.usageRange} 天 · ${creditsKnown ? "已记录" : "尚未记录"}`, creditsKnown ? "" : "is-empty", creditsKnown ? "智点" : ""),
      kpi("请求", formatNumber(requests), `近 ${state.usageRange} 天`),
      kpi("输入 Token", formatTokens(totalInput), `新增 ${formatTokens(input)} · 缓存 ${formatTokens(cache)}`),
      kpi("输出 Token", formatTokens(output), `平均每次 ${requests ? formatTokens(Math.round(output / requests)) : "—"}`),
      kpi("缓存命中", cacheHit == null ? "—" : `${(cacheHit * 100).toFixed(1)}%`, "缓存读取 / 总输入", cacheHit == null ? "is-empty" : ""),
    );

    const labels = {
      consumed: { title: "每日消耗", sub: `智点 · 近 ${state.usageRange} 天`, value: day => day.consumed, format: formatCredits, unit: "智点" },
      requests: { title: "每日请求", sub: `次 · 近 ${state.usageRange} 天`, value: day => day.requests, format: formatNumber, unit: "次" },
      tokens: { title: "每日 Token", sub: `输入 + 缓存 + 输出 · 近 ${state.usageRange} 天`, value: day => day.tokens, format: formatTokens, unit: "Token" },
    }[state.metric];
    $("usage-chart-title").textContent = labels.title;
    $("usage-chart-sub").textContent = labels.sub;
    renderChart($("usage-chart"), days, {
      value: labels.value,
      label: labels.title.replace("每日", ""),
      unit: labels.unit,
      format: labels.format,
      empty: "这个区间还没有记录。",
    });

    renderModelTable();
    renderAccountTable();
    renderRecentTable();
  }

  function renderModelTable() {
    const container = $("model-table");
    const models = state.data.models || [];
    if (!models.length) {
      container.replaceChildren(emptyState("还没有模型记录", "最近 30 天没有灵犀请求。"));
      return;
    }
    const columns = [
      { label: "模型", render: row => {
        const box = document.createElement("div");
        box.className = "model-name";
        const dot = document.createElement("i");
        const span = document.createElement("span");
        span.textContent = row.name || row.id;
        span.title = row.id;
        box.append(dot, span);
        return box;
      }},
      { label: "倍率", className: "num", render: row => row.rate == null ? "—" : `x${nf2.format(row.rate)}` },
      { label: "请求", className: "num", render: row => formatNumber(row.requests), title: row => `${formatNumber(row.requests)} 次` },
      { label: "输入 Token", className: "num", render: row => formatTokens((row.in || 0) + (row.cacheRead || 0)), title: row => formatNumber((row.in || 0) + (row.cacheRead || 0)) },
      { label: "输出 Token", className: "num", render: row => formatTokens(row.out), title: row => formatNumber(row.out) },
      { label: "缓存 Token", className: "num", render: row => formatTokens(row.cacheRead), title: row => formatNumber(row.cacheRead) },
      { label: "平均首字", className: "num", render: row => `${formatNumber(row.avgTtftMs)} ms` },
    ];
    container.replaceChildren(buildTable(columns, models, "模型分布"));
  }

  function renderAccountTable() {
    const container = $("account-table");
    const accounts = state.data.accounts || [];
    if (!accounts.length) {
      container.replaceChildren(emptyState("还没有账号", "登录灵犀后这里会出现账号对比。"));
      return;
    }
    const columns = [
      { label: "账号", render: row => {
        const span = document.createElement("span");
        span.className = "strong";
        span.textContent = row.name;
        return span;
      }},
      { label: "余额", className: "num", render: row => row.balance == null ? "—" : formatNumber(row.balance) },
      { label: "今日消耗", className: "num", render: row => row.today?.consumed == null ? "—" : `${formatCredits(row.today.consumed)} 智点` },
      { label: "7 天消耗", className: "num", render: row => row.week?.consumed == null ? "—" : `${formatCredits(row.week.consumed)} 智点` },
      { label: "请求", className: "num", render: row => formatNumber(row.requests30d || 0) },
    ];
    container.replaceChildren(buildTable(columns, accounts, "账号对比"));
  }

  function renderRecentTable() {
    const container = $("recent-table");
    const recent = (state.data.recent || []).filter(row => state.account === "all" || row.account === state.account);
    $("recent-count").textContent = recent.length ? `最近 ${Math.min(state.recentLimit, recent.length)} 条 · 共 ${formatNumber(recent.length)} 条` : "暂无记录";
    if (!recent.length) {
      container.replaceChildren(emptyState("还没有请求", "这个账号最近没有灵犀请求。"));
      return;
    }
    const rows = recent.slice(0, state.recentLimit);
    const columns = [
      { label: "时间", className: "nowrap", render: row => timeSecOf(row.at) },
      { label: "账号", render: row => accountName(row.account) },
      { label: "模型", render: row => {
        const span = document.createElement("span");
        span.textContent = row.model;
        span.title = row.model;
        return span;
      }},
      { label: "输入 Token", className: "num", render: row => formatTokens((row.in || 0) + (row.cacheRead || 0)), title: row => `${formatNumber((row.in || 0) + (row.cacheRead || 0))}（缓存 ${formatNumber(row.cacheRead)}）` },
      { label: "输出 Token", className: "num", render: row => formatTokens(row.out), title: row => formatNumber(row.out) },
      { label: "耗时", className: "num", render: row => row.ms ? `${nf1.format(row.ms / 1000)} s` : "—" },
      { label: "状态", className: "num", render: row => {
        const span = document.createElement("span");
        span.className = row.status >= 200 && row.status < 300 ? "status-ok" : "status-bad";
        span.textContent = row.status >= 200 && row.status < 300 ? "成功" : String(row.status || "失败");
        return span;
      }},
    ];
    container.replaceChildren(buildTable(columns, rows, "最近请求"));
    if (recent.length > state.recentLimit) {
      const more = document.createElement("div");
      more.className = "lx-more";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "lx-chip";
      button.textContent = "显示更多";
      button.addEventListener("click", () => {
        state.recentLimit = Math.min(50, state.recentLimit + 20);
        renderRecentTable();
      });
      more.append(button);
      container.append(more);
    }
  }

  function buildTable(columns, rows, caption) {
    const table = document.createElement("table");
    const cap = document.createElement("caption");
    cap.className = "sr-only";
    cap.textContent = caption;
    table.append(cap);
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const column of columns) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = column.label;
      if (column.className) th.className = column.className;
      headRow.append(th);
    }
    thead.append(headRow);
    table.append(thead);
    const tbody = document.createElement("tbody");
    for (const row of rows) {
      const tr = document.createElement("tr");
      for (const column of columns) {
        const td = document.createElement("td");
        if (column.className) td.className = column.className;
        const value = column.render ? column.render(row) : row[column.key];
        if (value instanceof Node) td.append(value);
        else td.textContent = value == null ? "—" : String(value);
        if (column.title) {
          const title = column.title(row);
          if (title) td.title = title;
        }
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
    return table;
  }

  function renderDetails() {
    const container = $("account-details");
    container.replaceChildren();
    const accounts = state.data.accounts || [];
    if (!accounts.length) {
      container.append(emptyState("还没有灵犀账号", "先在 Magpie 里登录 WPS 灵犀，再回来刷新。"));
      return;
    }
    for (const account of accounts) {
      const card = document.createElement("article");
      card.className = "lx-account lx-account-detail";
      card.append(accountCard(account, true));
      container.append(card);
    }
  }

  function renderNotes() {
    const container = $("notes");
    container.replaceChildren();
    for (const note of state.data.notes || []) {
      const p = document.createElement("p");
      p.textContent = note;
      container.append(p);
    }
    const unitNote = document.createElement("p");
    unitNote.textContent = "消耗、获得与余额均以智点显示；Token 只用于用量分析，不折算成智点。";
    container.append(unitNote);
    const source = document.createElement("p");
    source.textContent = "数据来源：Magpie 的 usage.jsonl、quotas.json、quota-history.json、plugin-checkin.json；不包含登录凭据与请求正文。";
    container.append(source);
  }

  function renderEmpty() {
    const container = $("kpis");
    container.replaceChildren(
      kpi("今日消耗", "—", "正在读取…", "is-empty"),
      kpi("今日获得", "—", "正在读取…", "is-empty"),
      kpi("当前余额", "—", "正在读取…", "is-empty"),
    );
    const trend = $("trend-chart");
    trend.replaceChildren(state.error
      ? emptyState("还没有生成数据", "插件写出第一份 data.js 后会自动出现。")
      : emptyState("正在读取灵犀用量…", "首次打开会建立智点消耗的基线。"));
    $("account-cards").replaceChildren(emptyState("正在读取账号", "请稍候…"));
    $("usage-kpis").replaceChildren();
    $("usage-chart").replaceChildren(emptyState("正在读取…", ""));
    $("model-table").replaceChildren();
    $("account-table").replaceChildren();
    $("recent-table").replaceChildren();
    $("account-details").replaceChildren();
    $("notes").replaceChildren();
    setLive(state.error ? "error" : "loading");
  }

  function setLive(tone) {
    const data = state.data;
    const live = $("live");
    live.dataset.tone = tone;
    const text = $("live-text");
    if (tone === "live") text.textContent = `已连接 · ${timeOf(data?.generated)}`;
    else if (tone === "cached") text.textContent = data?.generated ? `缓存 · ${timeOf(data.generated)}` : "读取中…";
    else if (tone === "loading") text.textContent = "刷新中…";
    else if (tone === "error") text.textContent = "连接失败";
    else text.textContent = "读取中…";
  }

  function setNotice(text, tone) {
    const notice = $("notice");
    if (!text) {
      notice.hidden = true;
      notice.textContent = "";
      notice.removeAttribute("data-tone");
      return;
    }
    notice.hidden = false;
    notice.textContent = text;
    if (tone) notice.dataset.tone = tone;
    else notice.removeAttribute("data-tone");
  }

  function emptyState(title, hint) {
    const box = document.createElement("div");
    box.className = "lx-empty";
    const wrap = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = title;
    wrap.append(strong);
    if (hint) {
      const p = document.createElement("span");
      p.textContent = hint;
      wrap.append(p);
    }
    box.append(wrap);
    return box;
  }

  function sparkline(values) {
    if (!Array.isArray(values)) return null;
    const points = values.map((value, index) => ({ value: Number(value), index }))
      .filter(point => Number.isFinite(point.value));
    if (points.length < 2) return null;
    const min = Math.min(...points.map(point => point.value));
    const max = Math.max(...points.map(point => point.value));
    const range = max - min || 1;
    const width = 120;
    const height = 28;
    const step = width / Math.max(1, values.length - 1);
    const coords = points.map(point => ({
      x: point.index * step,
      y: height - 3 - ((point.value - min) / range) * (height - 6),
    }));
    const line = coords.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
    const area = `${line} L${coords.at(-1).x.toFixed(1)} ${height} L${coords[0].x.toFixed(1)} ${height} Z`;
    const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none" });
    svg.append(svgEl("path", { d: area, class: "lx-spark-fill" }));
    svg.append(svgEl("path", { d: line }));
    return svg;
  }

  function svgEl(name, attrs = {}) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) {
      if (value != null) node.setAttribute(key, String(value));
    }
    return node;
  }

  function spanText(text) {
    const span = document.createElement("span");
    span.textContent = text;
    return span;
  }

  function sum(rows, key) {
    return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
  }

  function formatNumber(value) {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    return nf.format(Number(value));
  }

  function formatCredits(value) {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const number = Number(value);
    return Number.isInteger(number) ? nf.format(number) : nf1.format(number);
  }

  function formatTokens(value) {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const number = Number(value);
    return number >= 100_000 ? compact.format(number) : nf.format(number);
  }

  function timeOf(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? timeFmt.format(date) : "—";
  }

  function timeSecOf(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? timeSecFmt.format(date) : "—";
  }

  function relative(value) {
    if (!value) return "暂无记录";
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return "暂无记录";
    const diff = Date.now() - time;
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
    return `${Math.round(diff / 86_400_000)} 天前`;
  }

  function avatarLetter(name) {
    const chars = Array.from(String(name || "灵").trim());
    return chars[0] || "灵";
  }

  function avatarTone(key) {
    let hash = 0;
    for (const char of String(key || "")) hash = (hash * 31 + char.charCodeAt(0)) % 997;
    return hash % 4;
  }

  function accountName(key) {
    const account = (state.data?.accounts || []).find(item => item.key === key);
    return account?.name || `账号 ${key?.slice(0, 4) || ""}`;
  }
})();
